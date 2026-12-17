// SPDX-License-Identifier: MPL-2.0
import { device } from "./device.js";
import { browserSlot, forgetDevice } from "./profile.js";
import { connectRoute } from "./transport.mjs";
import { attachControl } from "./control.mjs";
import { binaryExchange } from "./exchange.js";
import { guidanceSession } from "./channel.mjs";
import { button, t } from "./ui.js";

const failure = (status, message) => Object.assign(new Error(message), { status });
const offline = () => failure(503, "This computer is offline. Try again when it reconnects.");
const ended = () => failure(410, "Reopen this conversation.");

export function connectPortal({ gate, resetView, renderNav, open, active, restore, forget, pause, guidanceChanged }) {
  const hosts = new Map();
  const views = new Map();
  const controller = new AbortController();
  const { signal } = controller;
  let client, names, trusted, saved, opening, timer, expiry, waitForHome, control, watching, dirty;
  const waiting = [];
  let working = 0;
  let revision = 0;

  function disconnect() {
    ++revision;
    clearTimeout(timer);
    clearTimeout(waitForHome);
    const previousControl = control;
    control = null;
    previousControl?.close();
    waitForHome = opening = null;
    const previous = [...hosts.values()];
    hosts.clear();
    views.clear();
    resetView();
    for (const host of previous) {
      host.request = null;
      clearTimeout(host.idle);
      clearTimeout(host.retry);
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
    clearTimeout(expiry);
    controller.abort();
    disconnect();
  }
  function end() {
    if (signal.aborted) return;
    document.documentElement.hidden = true;
    if (trusted && localStorage.getItem(browserSlot) === client.id) void forgetDevice(client.id, true);
    stop();
    if (client) forget();
    document.documentElement.hidden = false;
    gate(t("Access ended", "Dostęp zakończony"),
      t("Sign in again to open your conversations.", "Zaloguj się ponownie, żeby otworzyć rozmowy."),
      button(t("Start again", "Zacznij ponownie"), () => location.reload(), "primary"));
  }
  async function leave() {
    const id = trusted ? client.id : !client && localStorage.getItem(browserSlot);
    if (trusted) void client.leaveTab().catch(() => {});
    stop();
    forget();
    if (id) await forgetDevice(id, true);
    location.replace("/app/");
  }
  const lockLabel = () => trusted || !client && localStorage.getItem(browserSlot)
    ? t("Lock this browser", "Zablokuj przeglądarkę") : t("Lock this tab", "Zablokuj kartę");
  const exit = () => button(lockLabel(), leave);
  const retry = host => button(t("Try again", "Spróbuj ponownie"), () => {
    if (!host) return location.reload();
    host.blockedUntil = 0;
    clearTimeout(host.retry);
    host.retry = null;
    readNavigation(host);
  }, "primary");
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
        environments.push({ ...row, name: names.get(host.route.host) ?? row.name,
          ready: !!host.request && row.ready });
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
        const value = await limited(() => request("search", { query, spaceId }, deadline));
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
    if (action === "open") body.seen = host.nav?.revision;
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
    if (action === "open" || action === "poll") {
      const fields = value.state ?? value.delta?.set;
      if (fields?.host !== undefined) fields.host = names.get(host.route.host) ?? fields.host;
      if (value.navigation) host.nav = { ...value.navigation, revision: value.revision };
      if (action === "open" || value.navigation) value.navigation = navigation();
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
    if (active()) {
      guidanceChanged();
      return renderNav(nav);
    }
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
      end();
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
    clearTimeout(host.idle);
    clearTimeout(host.retry);
    host.channel?.close();
    if (selected(host)) {
      saved = {};
      resetView();
    }
    if (notify) refresh();
  }

  // Limit fan-out across services. A foreground open bypasses this queue.
  async function limited(run) {
    if (working >= 3) await new Promise(resolve => waiting.push(resolve));
    else working++;
    try { return await run(); }
    finally {
      if (waiting.length) waiting.shift()();
      else working--;
    }
  }

  function readNavigation(host) {
    if (!host?.request || host.blockedUntil > Date.now()) return;
    if (host.reading) { host.changed = true; return; }
    host.reading = true;
    const request = host.request;
    void limited(async () => {
      if (request !== host.request || signal.aborted) return;
      const nav = await request("navigation", {}, AbortSignal.timeout(20000));
      if (request !== host.request) return;
      host.nav = nav;
      host.delay = 500;
      refresh();
    }).catch(error => {
      if (!host.request || request !== host.request) return;
      if (error.status === 401 || error.status === 403) return revoke(host);
      retryHost(host);
    }).finally(() => {
      host.reading = false;
      if (host.changed) { host.changed = false; readNavigation(host); }
    });
  }

  function retryHost(host) {
    if (host.retry || !host.request || signal.aborted || host.route.mode === "offline" || host.blockedUntil === Infinity) return;
    host.retry = setTimeout(() => {
      host.retry = null;
      if (!document.hidden) readNavigation(host);
    }, Math.max((host.blockedUntil || 0) - Date.now(), host.delay * (0.8 + Math.random() * 0.4)));
    host.delay = Math.min(30000, host.delay * 2);
  }

  function park(host) {
    if (!host.channel?.binary || host.users || [...views.values()].some(view => view.host === host)) return;
    clearTimeout(host.idle);
    host.idle = setTimeout(() => {
      if (host.users || [...views.values()].some(view => view.host === host)) return;
      const channel = host.channel;
      host.channel = host.opening = null;
      channel?.close();
    }, 2500);
  }

  function connect(host, brief) {
    if (host.opening) return host.opening;
    const ready = Promise.withResolvers();
    let channel;
    const options = {
      control, brief,
      onopen(c) {
        if (hosts.get(host.route.id) !== host || host.channel !== c) return c.close();
        host.blockedUntil = 0;
        if (host.route.service === "guidance") {
          const grant = guidanceSession(c, host.route, () => hosts.get(host.route.id) === host &&
            host.channel === c && !!host.request && !document.hidden && client.unlocked);
          ready.resolve((action, call, signal) => {
            if (action !== "guidance") throw ended();
            return grant.request(call, signal);
          });
        } else ready.resolve(binaryExchange(c));
      },
      onclose(code, reason, retryAt) {
        ready.reject(offline());
        if (channel !== host.channel) return;
        host.channel = host.opening = null;
        for (const [id, view] of views) if (view.host === host) views.delete(id);
        if (signal.aborted || hosts.get(host.route.id) !== host || !host.request) return;
        if (code === 4003) return revoke(host);
        if (selected(host, active()?.route ?? saved)) {
          saved = active()?.route ?? saved;
          host.nav = null;
          opening = null;
          resetView();
        }
        if (reason === "relay_limited") host.blockedUntil = retryAt || Date.now() + 30000;
        if (reason === "upgrade_required") host.blockedUntil = Infinity;
        if (reason === "upgrade_required" && !active()) {
          gate(t("Update required", "Wymagana aktualizacja"),
            t("Update Nostreka on this computer and its host. Your draft stays in this tab.",
              "Zaktualizuj Nostrekę na tym komputerze i na hoście. Szkic zostaje w tej karcie."), retry(host), exit());
        } else if (reason === "relay_limited" && !active()) {
          gate(t("Relay limit reached", "Wyczerpano limit transferu"),
            t("Try a direct connection on another network. Your draft stays in this tab.",
              "Spróbuj bezpośredniego połączenia w innej sieci. Szkic zostaje w tej karcie."), retry(host), exit());
        } else refresh();
        retryHost(host);
      },
    };
    channel = connectRoute(host.route, options);
    if (host.request && channel.active !== false) {
      host.channel = channel;
      host.opening = ready.promise;
    } else {
      channel.close();
      ready.reject(offline());
    }
    return ready.promise;
  }

  function service(host) {
    return async function request(action, body, requestSignal) {
      requestSignal?.throwIfAborted();
      if (request !== host.request || hosts.get(host.route.id) !== host) throw ended();
      const brief = ["navigation", "search", "resolve"].includes(action);
      clearTimeout(host.idle);
      host.users++;
      try {
        const invoke = await connect(host, brief);
        if (request !== host.request || !host.channel) throw ended();
        if (!brief && host.channel.binary && action === "open") host.channel.relayOnly(false);
        return await invoke(action, body, requestSignal);
      } finally {
        host.users--;
        park(host);
      }
    };
  }

  function sync(routes, refreshAll) {
    const granted = routes.filter(r => r.service === "host" || r.service === "tet" ||
      (r.service === "guidance" && r.guidance?.access === "edit"))
      .map(route => ({ ...route, grant: route.id }));
    for (const host of hosts.values()) {
      if (!granted.some(r => r.id === host.route.id && r.grant === host.route.grant)) revoke(host, false);
    }
    const selectedHost = active()?.route?.operator ?? saved.operator;
    granted.sort((a, b) => Number(b.host === selectedHost) - Number(a.host === selectedHost));
    for (const route of granted) {
      const host = hosts.get(route.id) ?? { route, users: 0, delay: 500 };
      hosts.set(route.id, host);
      Object.assign(host.route, route);
      if (route.mode === "offline") {
        host.request = null;
        host.channel?.close();
        if (route.service === "tet") host.nav = null;
        continue;
      }
      const connected = !!host.request;
      if (!connected) host.blockedUntil = 0;
      host.request ??= service(host);
      if (route.service !== "guidance" && (!connected || !host.nav || refreshAll && !selected(host))) readNavigation(host);
    }
    control?.subscribe(document.hidden ? [] : granted.filter(r => r.service !== "guidance").map(r => r.id));
    refresh();
  }

  function changed(source) {
    if (source !== control || signal.aborted || document.hidden) return;
    if (watching) dirty = true;
    else {
      clearTimeout(timer);
      timer = setTimeout(watch, 40);
    }
  }

  async function watch() {
    clearTimeout(timer);
    if (watching) { dirty = true; return; }
    const current = ++revision;
    watching = true;
    let delay = 3000;
    try {
      if (trusted && localStorage.getItem(browserSlot) !== client.id) return end();
      const status = await client.status(signal);
      if (signal.aborted || current !== revision) return;
      const routes = await client.routes(status).catch(() => { if (current === revision) end(); });
      if (signal.aborted || current !== revision) return;
      if (!routes.some(r => r.service !== "guidance") || routes.some(r => !r.web ||
          r.expires <= Date.now() || (!trusted || r.service === "guidance") && !r.expires)) return end();
      // Status requests can be stalled. Never extend the local deadline.
      if (!trusted) expiry ??= setTimeout(end, Math.min(...routes.map(r => r.expires)) - Date.now());
      const initial = !control;
      if (!control) {
        const info = await client.attach(signal);
        if (signal.aborted || current !== revision) return;
        const endpoint = await attachControl(location.origin, info, {
          signal, web: trusted, onchange: changed,
          onhint(id, source) {
            if (source === control && !document.hidden && !selected(hosts.get(id) ?? { route: {} })) readNavigation(hosts.get(id));
          },
          onlost(code, source) {
            if (source !== control || signal.aborted) return;
            if (code === 4003) return end();
            control = null;
            suspend();
          },
        });
        if (signal.aborted || current !== revision) return endpoint.close();
        control = endpoint;
      }
      if (control && control.version !== status.version) dirty = true;
      sync(routes, initial || !control || document.documentElement.hidden);
      document.documentElement.hidden = document.hidden;
      delay = Math.min(20_000, ...routes.filter(r => r.expires).map(r => r.expires - Date.now()));
    } catch (error) {
      if (signal.aborted || current !== revision) return;
      if ([401, 403, 409, 410].includes(error.status)) return end();
      if (error.status === 426) {
        stop();
        document.documentElement.hidden = false;
        return gate(t("Update required", "Wymagana aktualizacja"),
          t("Reload to use the latest version.", "Odśwież stronę, aby użyć najnowszej wersji."), retry());
      }
      document.documentElement.hidden = false;
      if (!active()) gate(t("Can’t reach Connect", "Brak połączenia z Connect"),
        t("Check your connection. We’ll keep trying.", "Sprawdź połączenie z siecią. Spróbujemy ponownie."), exit());
    } finally {
      watching = false;
      if (!signal.aborted && !document.hidden && (current === revision || dirty)) {
        timer = setTimeout(watch, dirty ? 50 : delay);
      }
      dirty = false;
    }
  }

  async function start() {
    try {
      if (!isSecureContext || !crypto.subtle) {
        return gate(t("Secure connection required", "Wymagane bezpieczne połączenie"),
          t("Open this page over HTTPS.", "Otwórz tę stronę przez HTTPS."));
      }
      window.addEventListener("pagehide", stop, { once: true });
      const tabs = new BroadcastChannel("nostreka.sign-out");
      signal.addEventListener("abort", () => tabs.close(), { once: true });
      tabs.onmessage = end;
      window.addEventListener("storage", event => {
        if (trusted && (event.key === browserSlot || event.key === null) &&
            localStorage.getItem(browserSlot) !== client.id) end();
      }, { signal });
      const access = await device(gate, signal);
      if (!access || signal.aborted) return;
      ({ client, names, trusted } = access);
      saved = restore(client.id);
      // A suspended document must lose its channels and verify the current
      // grants before it can show private data or resume any requests.
      document.addEventListener("visibilitychange", suspend, { signal });
      if (document.hidden) return suspend();
      await watch();
    } catch (error) {
      if (signal.aborted) return;
      if ([401, 409, 410].includes(error.status)) return end();
      if (["SecurityError", "QuotaExceededError", "InvalidStateError"].includes(error.name)) {
        return gate(t("Browser storage unavailable", "Brak dostępu do pamięci przeglądarki"),
          t("Allow this site to save data and try again.",
            "Zezwól tej stronie na zapis danych i spróbuj ponownie."), retry());
      }
      if (error.status === 403) {
        stop();
        return gate(t("Host not verified", "Host niezweryfikowany"),
          t("Check the host key and your access before trying again.",
            "Sprawdź klucz hosta i uprawnienia przed ponowną próbą."), retry());
      }
      gate(t("Couldn’t open Nostreka AI", "Nie udało się otworzyć Nostreki AI"),
        t("Check your connection and try again.", "Sprawdź połączenie z siecią i spróbuj ponownie."), retry(), exit());
    }
  }
  async function hostLoad(routeId, signal) {
    const host = hosts.get(routeId);
    if (!client?.unlocked || host?.route.service !== "host" || !host.request || document.hidden) return null;
    const value = await host.request("hostLoad", {}, signal).catch(() => null);
    return client.unlocked && hosts.get(routeId) === host && host.request && !document.hidden ? value : null;
  }
  function guidanceAccess(state) {
    const view = active();
    const contact = hosts.get(view?.route.grant);
    if (!client?.unlocked || document.hidden || !contact?.request || contact.route.service !== "tet" ||
        !selected(contact) || view.route.originRef || view.route.environmentId !== state?.environmentId ||
        state.mode !== "tet" || !state.contactOnly || state.readOnly || state.offline ||
        contact.route.expires <= Date.now() || navigation().homeId !== state.environmentId) return;
    const space = state.spaces.find(s => s.id === state.spaceId && !s.archived);
    if (!space) return;
    const editor = grants("guidance").find(({ route: r }) => r.host === contact.route.host &&
      r.device === contact.route.device && r.tetRouteId === contact.route.id &&
      r.expires <= (contact.route.expires ?? Infinity) && r.expires > Date.now() &&
      r.guidance.homeEnvironmentId === state.environmentId && r.guidance.spaceId === state.spaceId);
    return { host: names.get(contact.route.host), space: space.name,
      grant: editor?.route.id, ready: !!editor?.request };
  }
  async function changeGuidance(view, state, passphrase) {
    const access = guidanceAccess(state);
    if (active() !== view || !access || access.grant !== state.guidanceAccess?.grant) throw ended();
    if (access.grant) {
      await client.revoke(access.grant);
      const current = hosts.get(access.grant);
      if (current) revoke(current);
    } else {
      await client.allowTabGuidance(passphrase, { tetRouteId: view.route.grant,
        homeEnvironmentId: state.environmentId, spaceId: state.spaceId }, view.controller.signal);
    }
    if (active() !== view) throw ended();
    await watch();
  }
  async function guidance(view, state, method, params) {
    const routeId = guidanceAccess(state)?.grant;
    const host = hosts.get(routeId);
    const request = host?.request;
    if (!routeId || !request || view !== active() || routeId !== state.guidanceAccess?.grant ||
        params.environmentId !== state.environmentId || params.spaceId !== state.spaceId ||
        params.instanceId !== undefined) throw failure(403, "Editing access ended.");
    const { environmentId, instanceId, spaceId, ...fields } = params;
    const call = { method, spaceId, params: method === "editGuidance" ? fields : {} };
    const { status, data } = await request("guidance", call, view.controller.signal);
    if (active() !== view || guidanceAccess(state)?.grant !== routeId || request !== host.request) throw ended();
    if (status !== 200) throw failure(status, data.error);
    return data.value;
  }
  return { start, post, target, leave, lockLabel, unavailable, reconnect, navigation, hostLoad, guidance,
    guidanceAccess, changeGuidance };
}

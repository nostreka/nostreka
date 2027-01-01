// SPDX-License-Identifier: MPL-2.0
import { Connect } from "./connect.mjs";
import { browserName, device, leaveDevice } from "./device.js";
import { browserSlot, choices, claimTemporaryTab, defaultHost, forgetDevice, loadDevice, markTemporaryTabHidden, replaceDevice, saveChoice, saveDefaultHost, saveDevice, saveThreadView, signInSlot, threadViews } from "./profile.js";
import { connectRoute, joinParts, readHosts, reconcileHandoffs, refusals, storageRoute } from "./transport.mjs";
import { attachControl } from "./control.mjs";
import { binaryExchange, continuationDeleted, excludesPersonalGuidance, guidanceSpace, dictationHosts, messageFileResults, portalNavigation, remoteTabPlace, searchResults, storageExchange } from "./exchange.js";
import { guidanceSession } from "./channel.mjs";
import { button, date, notice, t, withdraw } from "./ui.js";
import { phraseReason } from "./integration.js";

const failure = (status, message) => Object.assign(new Error(message), { status });
const offline = () => failure(503, t("This computer is offline. Try again when it reconnects.",
  "Ten komputer jest offline. Spróbuj ponownie, gdy się połączy."));
const ended = () => failure(410, "Reopen this thread.");
const navigable = route => route.service === "tet" || route.service === "host";
const loadLimit = 20_000;
const storageEnded = () => failure(401, "Storage access ended.");
const serviceFor = route => ["tet", "spaces", "space"].includes(route.mode) || route.originRef ? "tet" : "host";

export function connectPortal({ gate, resetView, renderNav, open, active, restore, forget, pause, guidanceChanged, browsersChanged, modes, notifying, aside = () => false, openFleet }) {
  const hosts = new Map();
  const management = new Map();
  const panels = new Map();
  const settings = new Set();
  let sessionManage;
  let supportsNewFleet = false;
  let fleetDialogs = 0;
  let heldOpening = false;
  let lastOldFleets = [];
  let lastReplacement = null;
  let dismissedReplacement = null;
  // Browser routes by Browser, and the module that shows their tabs once somebody opens one.
  let browsers = new Map(), browserSessions, shownAccess, browser, browserModule;
  const views = new Map();
  const revokedStorage = new Map();
  const controller = new AbortController();
  const { signal } = controller;
  // What each home knew when its grant ended. They decide for their threads until a home is back.
  const formerHomes = new Map();
  let client, names, trusted, saved, opening, timer, waitForHome, slow, control, watching, dirty;
  let attached = Promise.withResolvers(), tick = Date.now();
  const waiting = [];
  let working = 0;
  let revision = 0;

  function disconnect() {
    ++revision;
    syncManagement([]);
    clearTimeout(timer);
    clearTimeout(waitForHome);
    clearTimeout(slow);
    const previousControl = control;
    control = null;
    previousControl?.close();
    waitForHome = opening = null;
    heldOpening = false;
    const previous = [...hosts.values()];
    hosts.clear();
    revokedStorage.clear();
    formerHomes.clear();
    views.clear();
    browsers = new Map();
    browser?.close();
    movePreviews.clear();
    resetView();
    for (const host of previous) {
      host.request = null;
      clearTimeout(host.idle);
      clearTimeout(host.retry);
      host.channel?.close();
    }
  }
  function verify() {
    clearTimeout(timer);
    timer = setTimeout(watch, 0);
  }
  // Losing the socket says nothing about the grants. Keep the page and attach again, also in the background.
  function detached() {
    control = null;
    attached = Promise.withResolvers();
    verify();
  }
  // Timers stop while the computer sleeps or the browser freezes the tab. A socket from
  // before that can be dead without a close event.
  function awake() {
    const slept = Date.now() - tick > 90_000;
    tick = Date.now();
    if (slept) control?.probe(3000);
  }
  // A proxy reload or a short network gap drops the control socket for a moment.
  // Requests wait for the next one instead of failing.
  function reattached(requestSignal) {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(10_000), ...(requestSignal ? [requestSignal] : [])]);
    return new Promise((resolve, reject) => {
      stop.addEventListener("abort", () => reject(requestSignal?.aborted ? requestSignal.reason : offline()), { once: true });
      attached.promise.then(resolve);
    });
  }
  function stop() {
    controller.abort();
    disconnect();
  }
  function end() {
    if (signal.aborted) return;
    if (client) void forgetDevice(client.id, trusted);
    stop();
    if (client) forget();
    gate(t("Access ended", "Dostęp zakończony"),
      t("Sign in again to open your threads.", "Zaloguj się ponownie, żeby otworzyć wątki."),
      button(t("Start again", "Zacznij ponownie"), () => location.reload(), "primary"));
  }
  async function leave() {
    const remember = client ? trusted : !!localStorage.getItem(browserSlot);
    const id = client?.id ?? (remember ? localStorage.getItem(browserSlot) : sessionStorage.getItem(signInSlot));
    stop();
    forget();
    if (id) await leaveDevice(id, remember, client);
    const offlineNote = typeof navigator === "object" && navigator.onLine === false
      ? " " + t("This session stays listed in Fleet until you log it out there or 30 days pass.",
        "Ta sesja pozostanie na liście we Flocie, dopóki nie wylogujesz jej z innego urządzenia lub nie minie 30 dni.")
      : "";
    gate(remember ? t("This browser is locked", "Ta przeglądarka jest zablokowana")
      : t("This tab is locked", "Ta karta jest zablokowana"),
      t("You’re still signed in to your account.", "Nadal jesteś zalogowany na konto.") + offlineNote,
      button(t("Sign in", "Zaloguj się"), () => location.reload(), "primary"));
  }
  const lockLabel = () => trusted || !client && localStorage.getItem(browserSlot)
    ? t("Lock this browser", "Zablokuj przeglądarkę") : t("Lock this tab", "Zablokuj kartę");
  const exit = () => button(lockLabel(), leave);
  function denied() {
    gate(t("Couldn’t verify access", "Nie udało się potwierdzić dostępu"),
      t("Your sign-in is still saved. Try again or lock this device.",
        "Dane logowania są nadal zapisane. Spróbuj ponownie lub zablokuj dostęp na tym urządzeniu."), retry(), exit());
  }
  const retry = host => button(t("Try again", "Spróbuj ponownie"), () => {
    if (!host) return location.reload();
    host.blockedUntil = 0;
    clearTimeout(host.retry);
    host.retry = null;
    readNavigation(host);
  }, "primary");
  const available = () => button(t("Open available threads", "Otwórz dostępne wątki"), () => {
    if (opening) resetView();
    forgetSaved();
    refresh();
  }, "primary");

  function grants(service) {
    return [...hosts.values()].filter(h => h.route.service === service);
  }

  // Each home keeps what it last said about Spaces. That still decides which threads take messages while it is away.
  function navigation() {
    const executors = grants("host"), homes = grants("tet");
    const nav = portalNavigation(executors, homes, names);
    // Two homes are never listed together, but each still decides about the threads it placed.
    for (const home of homes) {
      if (home.nav?.home) home.known = homes.length === 1 ? nav : portalNavigation(executors, [home], names);
    }
    return nav;
  }

  const threadKey = ({ environmentId, threadId }) => JSON.stringify([environmentId, threadId]);

  function spaceFrom(home, id) {
    const spaces = home.nav?.spaces ?? home.known?.spaces ?? [];
    return spaces.find(space => space.id === id) ?? (id === "personal" ? { id: "personal", open: true, seesOthers: true, visibleToOthers: true } : null);
  }
  function stricterSpace(a, b) {
    if (!a || !b) return null;
    if (a.id === b.id) return a;
    return {
      id: b.id !== "personal" ? b.id : a.id,
      name: b.name ?? a.name,
      open: !!(a.open && b.open),
      seesOthers: a.seesOthers !== false && b.seesOthers !== false,
      visibleToOthers: a.visibleToOthers !== false && b.visibleToOthers !== false,
      archived: !!(a.archived || b.archived),
    };
  }
  // null: the thread is not where the page believed, and only the home can say where it is.
  function moveSpace(home, entry) {
    if (entry.elsewhere) return null;
    const to = spaceFrom(home, entry.to);
    return entry.confirmed ? to : stricterSpace(spaceFrom(home, entry.from), to);
  }

  // The Space a home last gave this thread, or undefined for a thread no home has placed yet. A subagent follows its parent.
  function lastSpace({ environmentId, threadId, parentThreadId }, homes = grants("tet")) {
    navigation();
    const key = threadKey({ environmentId, threadId: parentThreadId ?? threadId });
    for (const home of homes) {
      const entry = home.moves?.get(key);
      if (entry) return moveSpace(home, entry);
    }
    const assignment = home => home.known?.assignments.find(({ ref }) => threadKey(ref) === key);
    // A home that placed the thread knows more than one that merely lists it.
    const placing = home => !!assignment(home) || !!home.placed?.has(key);
    for (const home of homes.sort((a, b) => placing(b) - placing(a))) {
      const { known, placed } = home, assigned = assignment(home);
      const id = assigned ? assigned.spaceId : placed?.get(key) ?? known?.threads.find(row => threadKey(row) === key)?.spaceId;
      const space = id && (known?.spaces.find(space => space.id === id) ?? (id === "personal" && { id }));
      if (space) return space;
      // The home put it in a Space that this page doesn't know.
      if (id && placing(home)) return null;
    }
  }

  // While the home is offline, messages still leave, but only a thread in Personal can fork. Once access to the home ended,
  // threads it kept in a closed Space take neither. A home that is still connecting gets a moment to say where the thread is.
  async function requireSpace(view, fork, signal) {
    const closed = space => !space || (space.id !== "personal" && (fork || !space.open));
    function blocked() {
      const [home, other] = grants("tet");
      if (home && !other && home.request && home.nav?.home) return false;
      // Without any home there are no Spaces, unless one had this thread before its grant ended. If several did, the strictest counts.
      if (!home) return [...formerHomes.values()].map(former => lastSpace(view, [former])).some(space => space !== undefined && closed(space));
      const last = lastSpace(view);
      const space = last === undefined ? view.space : last;
      return fork ? closed(space) : !space;
    }
    for (const until = Date.now() + 5000; blocked() && Date.now() < until &&
        grants("tet").some(home => home.request && !home.nav?.home);) {
      await new Promise(resolve => setTimeout(resolve, 100));
      signal?.throwIfAborted();
    }
    if (blocked() && (fork || !grants("tet").length)) throw fork ? keepSpace() : failure(503, t("Tet is offline.", "Tet jest offline.") + draftStays());
  }

  function executor(environmentId) {
    const matches = grants("host").filter(h => h.nav?.environments.some(e => e.environmentId === environmentId));
    if (matches.length !== 1) throw failure(403, "Access to this computer is unavailable.");
    if (!matches[0].request) throw offline();
    return matches[0];
  }

  // Another computer or the home knows a computer by its own name. Fleet's name is the same everywhere.
  function computer(environmentId, own) {
    return names.get(grants("host").find(h => h.nav?.environments.some(e => e.environmentId === environmentId))?.route.host) ?? own;
  }
  const renamed = row => ({ ...row, label: computer(row.environmentId, row.label) });

  const noTetAccess = () => t("This browser has no access to Tet. Unlock Fleet with your passphrase to add access.",
    "Ta przeglądarka nie ma dostępu do Teta. Odblokuj Fleet hasłem, żeby go dodać.");

  function target(route) {
    const nav = navigation();
    if (serviceFor(route) === "tet") {
      if (!grants("tet").length) throw failure(403, noTetAccess());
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

  // The host and the home can live on different computers. Ask each
  // current grant directly and discard replies from any replaced channel.
  // The person searches every Space, whichever conversation is open.
  async function search({ query, similar, wait }, signal) {
    const nav = navigation();
    if (similar) {
      const home = nav.home && grants("tet").find(h => h.route.host === nav.split);
      if (!home?.request) return { refs: [] };
      // An older home ignores `similar` and answers with word matches, which carry no refs.
      const { value } = await limited(() => home.request("search", { query, similar }, signal));
      return { refs: value.refs ?? [] };
    }
    const sources = [...grants("host"), ...(nav.home ? grants("tet") : [])];
    const results = await readHosts(sources, async (host, deadline) => {
      const request = host.request;
      if (!request || !host.nav) throw offline();
      try {
        const { session, value } = await limited(() => request("search", { query }, deadline));
        return { host, request, session, value };
      } catch (error) {
        if (error.status === 401 && host.request === request) revoke(host);
        throw error;
      }
    }, signal, 9000, wait ? 9000 : 1500);
    signal?.throwIfAborted();
    const current = navigation();
    return searchResults(results, current, !!grants("tet").length);
  }

  // The home never searches the threads of other computers, so each one looks through its own messages.
  async function messageFiles({ query, thread }, signal) {
    const results = await readHosts(grants("host"), async (host, deadline) => {
      const request = host.request;
      if (!request || !host.nav) throw offline();
      try {
        const { session, value } = await limited(() => request("search", { query, thread, files: true }, deadline));
        return { host, request, session, value };
      } catch (error) {
        if (error.status === 401 && host.request === request) revoke(host);
        throw error;
      }
    }, signal, 12000, 2500);
    signal?.throwIfAborted();
    return messageFileResults(results, navigation());
  }

  const keepSpace = () => failure(503, t("Tet must be online to keep this thread in its Space.",
    "Tet musi być online, żeby wątek pozostał w swoim Space."));

  function spaceKnown(id) {
    navigation();
    return id === "personal" || grants("tet").some(home => home.known?.spaces.some(space => space.id === id));
  }

  function lastProject(ref) {
    const nav = navigation();
    const row = nav.assignments?.find(a => a.ref.environmentId === ref.environmentId && a.ref.threadId === ref.threadId);
    if (!row?.projectId) return null;
    const proj = nav.spaces.find(s => s.id === row.projectId && s.parentId === (row.spaceId || "personal"));
    return proj?.id ?? null;
  }

  // Only Tet chooses the new ID. The work channel receives no Space or Tet credentials.
  async function reserveThread(route, fork, signal) {
    const [home, other] = grants("tet");
    const { environmentId } = route;
    const spaceId = fork ? lastSpace(route)?.id : route.spaceId || "personal";
    const nav = navigation();
    const wanted = fork ? lastProject(route) : route.spaceProjectId;
    // Without the home nobody could keep the project the person chose.
    if (!fork && wanted && !nav.home) throw keepSpace();
    const project = wanted && nav.spaces.find(s => s.id === wanted && s.parentId === spaceId);
    const projectId = project?.id ?? null;
    if (!home && (fork || (spaceId === "personal" && !projectId))) return;
    const request = !other && home?.request;
    if (!request && spaceId === "personal" && !projectId) return;
    if (!request || !spaceId) throw keepSpace();
    const ref = await request("reserve", { environmentId, spaceId, ...(projectId && { projectId }) }, signal);
    if (home.request !== request || ref?.environmentId !== environmentId || !ref.threadId) throw ended();
    return ref.threadId;
  }

  const pendingMoves = new Set();
  const movePreviews = new Map();
  let moveEpoch = 0;
  const tetOfflineMove = () => failure(503, t("Tet must be online to move a thread.",
    "Tet musi być online, żeby przenieść wątek."));

  async function moveLiveThread(method, { environmentId, threadId, parentThreadId }, to, preview, requestSignal) {
    if (!environmentId || !threadId || parentThreadId) throw failure(409, "This thread is not ready to move.");
    const [home, other] = grants("tet");
    if (other || !home?.request || !home.nav?.home) throw tetOfflineMove();
    const key = threadKey({ environmentId, threadId });
    const saved = movePreviews.get(key);
    const spaceId = (method === "move" && saved?.spaceId) || (lastSpace({ environmentId, threadId })?.id ?? "personal");
    const ref = { source: "seszat", environmentId, threadId };
    const request = home.request;
    const entry = method === "move" ? { from: spaceId, to, settled: null, confirmed: false } : null;
    const earlier = home.moves?.get(key);
    if (entry) (home.moves ??= new Map()).set(key, entry);
    let value;
    try {
      // Closing the view must not abort an already-sent move.
      value = await request(method, {
        spaceId, ref, to,
        ...(method === "move" && { preview: preview ?? saved?.preview }),
      }, method === "move" ? signal : requestSignal);
    } catch (error) {
      const answered = request === home.request;
      const elsewhere = answered && error.status === 404;
      if (elsewhere || (entry && !(answered && error.status >= 400 && error.status < 500))) {
        // A lost reply may hide a finished move, and after a 404 the old Space is known to be wrong. Ask the home.
        // A newer move of the same thread keeps its own entry.
        const unsure = Object.assign(entry ?? { from: spaceId, to, confirmed: false }, { elsewhere, settled: ++moveEpoch });
        if (!entry && home.moves?.get(key)?.settled !== null) (home.moves ??= new Map()).set(key, unsure);
        movePreviews.delete(key);
        refresh();
        if (answered) readNavigation(home);
      } else if (entry && home.moves.get(key) === entry) {
        // This move changed nothing, but an earlier one may have.
        if (earlier) home.moves.set(key, earlier);
        else home.moves.delete(key);
        refresh();
        if (earlier) readNavigation(home);
      }
      if (error.status === 503 || request !== home.request) throw tetOfflineMove();
      if (elsewhere) {
        throw failure(404, t("This thread is no longer in that Space. The list will show where it is now.",
          "Tego wątku nie ma już w tym Space. Lista pokaże, gdzie jest teraz."));
      }
      if (error.status === 410 || (error.status === 403 && /Unavailable through the Tet home/i.test(error.message))) {
        throw failure(426, t("Update Nostreka AI on Tet’s computer to move threads.",
          "Zaktualizuj Nostreka AI na komputerze Teta, żeby przenosić wątki."));
      }
      if (error.status === 409 && /finish before moving|not ready to move/i.test(error.message)) {
        throw failure(409, t("Wait for the thread to finish before moving it.",
          "Poczekaj, aż wątek skończy pracę, zanim go przeniesiesz."));
      }
      throw error;
    }
    if (method === "previewMove") {
      if (request !== home.request) throw tetOfflineMove();
      movePreviews.set(key, { spaceId, preview: value.preview });
      return value;
    }
    movePreviews.delete(key);
    entry.confirmed = true;
    entry.settled = ++moveEpoch;
    home.placed?.delete(key);
    const targetSpace = spaceFrom(home, to);
    for (const openView of views.values()) {
      if (openView.environmentId === environmentId && (openView.parentThreadId || openView.threadId) === threadId) {
        openView.spaceId = to;
        if (openView.space && targetSpace) openView.space = targetSpace;
      }
    }
    refresh();
    if (home.request) readNavigation(home);
    return value;
  }
  function reconcileMoves() {
    const [home, other] = grants("tet");
    if (other || !home?.request || !home.nav?.handoffs?.length) return;
    reconcileHandoffs(home.nav.handoffs, ({ environmentId, threadId }) => {
      const host = grants("host").find(h => h.request && !h.stale && h.nav?.environments.some(e => e.environmentId === environmentId && e.ready));
      return host?.nav.threads.find(t => t.environmentId === environmentId && t.threadId === threadId);
    }, params => home.request("finishHandoff", params, signal), pendingMoves);
  }

  async function reserveMove(view, environmentId, signal) {
    const [home, other] = grants("tet");
    if (!home) return;
    const request = home.request;
    const nav = navigation();
    const from = row => row.environmentId === view.environmentId && row.threadId === view.threadId;
    const row = nav.threads.find(from);
    if (other || !request || !nav.home || !row?.spaceId || row.unplaced) throw keepSpace();
    if (nav.assignments.some(a => a.helper && from(a.ref))) throw ended();
    // The home also carries the project over. A computer that cannot reserve still moves a thread of Personal.
    const carries = lastProject(view) && view.moveAction?.reservation && home.nav.handoffs;
    if (row.spaceId === "personal" && !row.originRef && !carries) return;
    if (!view.moveAction?.reservation || !home.nav.handoffs || (row.originRef && !home.nav.continuationsFollow)) throw failure(409, t("Update Nostreka AI on this computer and Tet’s computer.",
      "Zaktualizuj Nostreka AI na tym komputerze i komputerze Teta."));
    const handoffFrom = { environmentId: view.environmentId, threadId: view.threadId };
    const reservation = await request("reserve", { environmentId, spaceId: row.spaceId, handoffFrom }, signal);
    if (home.request !== request || !reservation?.handoffId || reservation.environmentId !== environmentId ||
        navigation().threads.find(from)?.spaceId !== row.spaceId) throw ended();
    readNavigation(home);
    return reservation;
  }

  const draftStays = () => t(" Your draft stays here.", " Szkic zostaje tutaj.");
  function historyRow({ source, environmentId, threadId }) {
    return navigation().history.find(({ ref }) => ref.source === source && ref.environmentId === environmentId && ref.threadId === threadId);
  }
  // Only the home knows the Space of an imported chat and of the thread that continues it. A work host reports Personal.
  // While the home is away, the last known Space keeps its rules.
  function chatSpace(view) {
    const nav = navigation();
    const id = nav.home && historyRow(view.archive)?.spaceId;
    const fromHistory = id && nav.spaces.find(space => space.id === id);
    const key = view.threadId && threadKey({ environmentId: view.environmentId, threadId: view.parentThreadId ?? view.threadId });
    const placed = key && (!nav.home || grants("tet").some(h => h.moves?.has(key)) ||
      nav.assignments.some(({ ref }) => threadKey(ref) === key));
    const resolved = placed ? lastSpace(view) : fromHistory;
    return view.space = resolved === null ? null : (resolved ?? view.space);
  }

  // The work host that answers an imported chat: where it already continues, the chosen computer or the only one.
  function replyHost(archive) {
    const live = historyRow(archive)?.live;
    const executors = grants("host");
    const chosen = live?.environmentId ?? defaultHost(client.id, trusted);
    const host = chosen ? executors.find(h => h.nav?.environments.some(e => e.environmentId === chosen)) :
      executors.length === 1 ? executors[0] : undefined;
    const environment = chosen ? host?.nav.environments.find(e => e.environmentId === chosen) : host?.nav?.environments[0];
    if (!executors.length) throw failure(503, t("This browser has no access to a computer that can answer. Unlock Fleet with your passphrase to add access.",
      "Ta przeglądarka nie ma dostępu do komputera, który może odpowiedzieć. Odblokuj Fleet hasłem, żeby go dodać.") + draftStays());
    const ready = host?.request && environment?.ready;
    // As with a new thread, ask which computer to use when the default is missing or away and another one is there.
    if (!ready && !live && executors.some(h => h.request && h.nav?.environments.some(e => e.ready))) return null;
    if (!ready) {
      const name = host && (names.get(host.route.host) ?? environment?.name);
      throw failure(503, (name ? name + t(" is offline.", " jest offline.") :
        live ? t("The computer with this thread is offline or access has ended.", "Komputer z tym wątkiem jest offline lub dostęp wygasł.") :
          t("Your default computer is offline or access has ended.", "Domyślny komputer jest offline lub dostęp wygasł.")) + draftStays());
    }
    return environment.environmentId;
  }

  // A reply to an imported chat runs on a work host. Its view there stays behind the chat until the message is confirmed.
  async function openReply({ archive, space }, environmentId, threadId, signal) {
    const route = { environmentId, threadId, ...modes(environmentId) };
    target(route);
    let { value } = await post("open", { ...route, archive }, signal);
    const { id } = value;
    Object.assign(views.get(id), { reserved: true, space });
    // An existing thread takes a message only once its model is known.
    const limit = AbortSignal.timeout(loadLimit);
    try {
      for (let { loading } = value.state; threadId && loading; loading = value.state?.loading ?? loading) {
        ({ value } = await post("poll", { id, after: value.version, seen: value.revision }, AbortSignal.any([limit, ...(signal ? [signal] : [])])));
      }
    } catch (error) {
      void post("close", { id }).catch(() => {});
      if (!limit.aborted || signal?.aborted) throw error;
      throw failure(503, t("This thread didn’t load in time. Try again.", "Wątek nie wczytał się na czas. Spróbuj ponownie.") + draftStays());
    }
    return id;
  }

  async function prepareReply(view, { repeat, bytes = 0, ...params }, signal) {
    const { host: home, archive } = view;
    const spaceId = chatSpace(view)?.id;
    if (!spaceId) throw failure(503, t("Tet is offline.", "Tet jest offline.") + draftStays());
    const environmentId = replyHost(archive);
    if (params.method !== "send" || !environmentId) throw failure(409, "Cannot prepare this send.");
    closeReply(view);
    // Reach the host first. The home ties the chat to it for good.
    let id = await openReply(view, environmentId, undefined, signal);
    try {
      const { context, contextFiles = [], ...ref } = await home.request("reserve", { environmentId, spaceId, archive, replaces: view.gone }, signal);
      if (ref.environmentId !== environmentId || !ref.threadId) throw ended();
      const files = [];
      // Repeating the message that starts the thread stays a start, even when the thread turned up meanwhile.
      const exists = !repeat?.create && executor(environmentId).nav.threads.some(row => row.threadId === ref.threadId);
      if (exists) {
        void post("close", { id }).catch(() => {});
        id = await openReply(view, environmentId, ref.threadId, signal);
      } else {
        // The person's own files come first within the limit of one web message.
        let left = 56 * 1024 * 1024 - bytes;
        for (const { name, mime, size, ref } of contextFiles) {
          if (size > left) {
            context.notAttached[mime.startsWith("image/") ? "pictures" : "otherFiles"]++;
            const { files: names } = context.entries.findLast(entry => entry.files.includes(name));
            names.splice(names.indexOf(name), 1);
            continue;
          }
          left -= size;
          const { bytes } = await home.request("call", { id: view.id, method: "openFile", params: { ref } }, signal);
          files.push({ name, mime, file: new Blob([bytes], { type: mime }) });
        }
        params = { ...params, reservedThreadId: ref.threadId, archive: context, title: historyRow(archive)?.title };
      }
      if (repeat && (exists || repeat.create)) params.repeat = repeat;
      const { value } = await post("call", { id, method: "prepareSend", params }, signal);
      if (!exists && context && !value.archive) {
        throw failure(426, t("Update Nostreka on the computer that answers.", "Zaktualizuj Nostrekę na komputerze, który odpowiada."));
      }
      view.gone = undefined;
      view.reply = { id, files, ref };
      return { value };
    } catch (error) {
      void post("close", { id }).catch(() => {});
      throw error;
    }
  }

  async function replyToArchive(view, { method, params, operationId }, signal) {
    if (method === "prepareSend") return prepareReply(view, params, signal);
    if (method === "send") {
      if (!view.reply) throw ended();
      const { id, files, ref } = view.reply;
      try {
        return await post("call", { id, method, operationId, params: { ...params, files: [...files, ...params.files] } }, signal);
      } catch (error) {
        // The page repeats the reply, and its next preparation starts a new thread.
        if (error.message === continuationDeleted) view.gone = { source: "seszat", environmentId: ref.environmentId, threadId: ref.threadId };
        if (error.message !== "This conversation already continues in another window.") throw error;
        throw Object.assign(failure(409, t("This thread already continues in another window. Send again to add your message.",
          "Ten wątek trwa już w innym oknie. Wyślij ponownie, żeby dodać wiadomość.")), { refused: true });
      } finally { closeReply(view); }
    }
    const id = await openReply(view, params.ref.environmentId, undefined, signal);
    try { return await post("call", { id, method, params }, signal); }
    finally { void post("close", { id }).catch(() => {}); }
  }

  // Tet's home has no speech engine. A blank view on another of the person's computers reaches its dictation.
  let voice;
  const dictates = () => dictationHosts(grants("host"), voice).length > 0;
  // A computer reports threads, not settings. Ask again when the person may have just set dictation up.
  function findVoices() {
    if (!dictates()) for (const host of grants("host")) readNavigation(host);
  }
  async function askVoice({ environmentId }, method, params, signal) {
    const route = { environmentId, ...modes(environmentId) };
    target(route);
    const { value: { id, binary } } = await post("open", route, signal);
    try { return (await post("call", { id, method, params: await params(binary) }, signal)).value; }
    finally { void post("close", { id }).catch(() => {}); }
  }
  async function dictation(signal) {
    let answer;
    for (const host of dictationHosts(grants("host"), voice)) {
      const state = await askVoice(host, "dictation", () => ({}), AbortSignal.any([signal, AbortSignal.timeout(15_000)])).catch(() => null);
      signal.throwIfAborted();
      const { environmentId } = host, computer = names.get(host.operator) ?? host.name;
      if (state?.ready) {
        voice = environmentId;
        return { ...state, environmentId, computer };
      }
      if (state) answer ??= { ...state, environmentId, computer };
    }
    if (!answer) throw offline();
    return answer;
  }
  // The recording goes only to the computer the person was told about.
  function dictate(file, signal) {
    const host = dictationHosts(grants("host"), voice).find(row => row.environmentId === voice);
    if (!host) throw offline();
    const { name, type: mime } = file;
    return askVoice(host, "dictate", async binary => ({ files: [{ name, mime,
      ...(binary ? { file } : { base64: new Uint8Array(await file.arrayBuffer()).toBase64() }) }] }), signal);
  }

  function closeReply(view) {
    if (view.reply) void post("close", { id: view.reply.id }).catch(() => {});
    view.reply = undefined;
  }

  function storageOffline(host, id) {
    return failure(503, `${names.get(host?.route.host) || host?.storageMeta?.name || host?.storageHostId || id} is offline`);
  }

  function storageService(host) {
    return async function request(run, signal) {
      signal?.throwIfAborted();
      if (request !== host.request || host.invalid || host.blockedUntil > Date.now()) throw storageOffline(host);
      clearTimeout(host.idle);
      host.users++;
      let released = false;
      function release() {
        if (released) return;
        released = true;
        host.users--;
        park(host);
      }
      try {
        if (!control) await reattached(signal);
        const opening = connect(host, false);
        const exchange = await opening;
        signal?.throwIfAborted();
        if (request !== host.request || host.opening !== opening) throw storageOffline(host);
        const value = await run(exchange);
        if (!value?.stream) {
          release();
          return value;
        }
        // Keep the channel leased until consumption, even if the caller abandons a stalled stream.
        const reader = value.stream.getReader();
        reader.closed.then(release, release);
        const stream = new ReadableStream({
          start(controller) {
            reader.closed.catch(error => controller.error(revokedStorage.has(host.route.id) ? storageEnded() : error));
          },
          async pull(controller) {
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
          },
          cancel(reason) { release(); return reader.cancel(reason); },
        }, { highWaterMark: 0 });
        return { ...value, stream };
      } catch (error) {
        release();
        if (revokedStorage.has(host.route.id)) throw storageEnded();
        if (!host.channel && !signal?.aborted && error.status !== 403) throw storageOffline(host);
        throw error;
      }
    };
  }

  async function storageHost(id, signal) {
    const routes = grants("storage");
    let host = routes.find(h => h.storageHostId === id);
    if (!host) {
      // Connect routes identify operators. Only the authenticated hello identifies their storage.
      const unknown = routes.filter(h => !h.storageHostId && !h.invalid && h.request);
      try {
        host = await Promise.any(unknown.map(async h => {
          await h.request(() => {}, signal);
          if (h.storageHostId !== id) throw storageOffline(null, id);
          return h;
        }));
      } catch {
        signal?.throwIfAborted();
        // A grant revoked before hello has no known storage identity.
        if ([...revokedStorage.values()].some(m => m?.hostId === id)) throw storageEnded();
      }
    }
    if (!host?.request) throw storageOffline(host, id);
    return host;
  }

  async function storageStatus(snapshot, signal) {
    const remotes = new Map();
    snapshot.hostName = names.get(grants("tet")[0]?.route.host) ?? snapshot.hostName;
    function unavailable({ hostId, name = hostId }, revoked, retryAt) {
      const limited = retryAt > Date.now();
      remotes.set(hostId, { ...remotes.get(hostId), hostId, name, online: false, revoked,
        error: revoked ? "Storage access ended." : `${name} is offline`,
        transport: { mode: "offline", relayLimited: limited, retryAt: limited ? retryAt : null } });
    }
    // The home's connection to storage does not prove that this browser has a live route.
    for (const row of snapshot.remoteHosts ?? []) {
      const named = { ...row, name: computer(row.hostId, row.name) };
      remotes.set(row.hostId, named);
      unavailable(named, false);
    }
    for (const meta of revokedStorage.values()) if (meta) unavailable(meta, true);
    await Promise.all(grants("storage").map(async host => {
      if (host.invalid) return;
      try {
        const row = await host.request?.(exchange => {
          const { hostId, name } = host.storageMeta;
          return storageRoute(snapshot, hostId, name, exchange, signal);
        }, signal);
        if (row) {
          remotes.set(row.hostId, row);
          return;
        }
      } catch { /* Missing storage must not block other Spaces. */ }
      if (host.storageMeta) unavailable(host.storageMeta, revokedStorage.has(host.route.id), host.blockedUntil);
    }));
    signal?.throwIfAborted();
    return { ...snapshot, remoteHosts: [...remotes.values()] };
  }

  const withheld = refusals();
  function libraryOnline() {
    const [home, other] = grants("tet");
    return !other && !!home?.request && !!home.nav?.homeId;
  }

  async function callHome(home, view, spaceId, method, params, signal) {
    // Work views and Tet views have unrelated IDs. Open a temporary home view for calls from a work host.
    const request = home.request;
    const temp = view.host !== home && await request("open", { mode: "spaces", spaceId }, signal, true);
    try {
      const value = await request("call", { id: temp ? temp.id : view.id, method, params }, signal);
      if (request !== home.request) throw ended();
      return value;
    } finally {
      if (temp) void request("close", { id: temp.id }).catch(() => {});
    }
  }

  async function spaceFiles(id, method, params = {}, signal) {
    const view = views.get(id);
    if (!view) throw ended();
    const [home, other] = grants("tet");
    if (other || !home?.request || !home.nav?.homeId) throw offline();
    const currentSpace = () => view.host === home ? view.spaceId : guidanceSpace(navigation(), { ...view, mode: "thread" })?.id;
    const spaceId = currentSpace();
    if (!spaceId) throw ended();
    // Another session can rebind a Space before its next navigation update reaches this tab.
    const { space } = await callHome(home, view, spaceId, "spaceStorageBindings", {}, signal);
    if (space?.id !== spaceId) throw ended();
    function check() {
      signal?.throwIfAborted();
      if (views.get(id) !== view || !home.request || !home.nav?.homeId || currentSpace() !== spaceId) throw ended();
    }
    check();
    if (!space.storageHostId || space.storageHostId === home.nav.homeId) {
      if (view.host !== home || ["spaceFilesReadStream", "spaceFilesUploadBuffer"].includes(method) || (method === "spaceFilesUploadChunk" && params.bytes)) {
        throw failure(400, "A remote storage host is required.");
      }
      return home.request("call", { id: view.id, method, params }, signal);
    }
    const host = await storageHost(space.storageHostId, signal);
    return host.request(async exchange => {
      check();
      if (method !== "spaceFilesUploadStatus") host.channel.recordUse?.();
      const { path, uploadId, revisionId } = params;
      switch (method) {
        case "spaceFilesList": return exchange.list(space, params, signal);
        case "spaceFilesStat": return exchange.stat(space, path, signal);
        case "spaceFilesRead": return exchange.read(space, path, params, signal);
        case "spaceFilesDownloadChunk": return exchange.downloadChunk(space, params, signal);
        case "spaceFilesReadStream": return exchange.readStream(space, path, { ...params, signal });
        case "spaceFilesUndoList": return exchange.undoList(space, path, signal);
        case "spaceFilesUndoRead": return exchange.undoRead(space, path, revisionId, signal);
        case "spaceFilesDeletionStatus": return exchange.deletionStatus(space, params, signal);
        case "spaceFilesLinks": return exchange.links(space, signal);
        // Access can be taken back in an archived Space too.
        case "spaceFilesWithdrawLink": return exchange.withdrawLink(space, params.link, signal);
        case "spaceFilesDeletedTexts": return exchange.deletedTexts(space, params, signal);
      }
      if (view.readOnly) throw failure(403, "Read-only Space.");
      switch (method) {
        case "spaceFilesWrite": return exchange.write(space, path, params, signal);
        case "spaceFilesCreateLink": return exchange.createLink(space, params, signal);
        case "spaceFilesMkdir": return exchange.mkdir(space, path, signal);
        case "spaceFilesMove": return exchange.move(space, params.from, params.to, params, signal);
        case "spaceFilesRemove": return exchange.remove(space, path, params, signal);
        case "spaceFilesTrash": return exchange.trash(space, path, params, signal);
        case "spaceFilesDeletePreview": return exchange.deletePreview(space, path, params, signal);
        case "spaceFilesDeletePermanently": return exchange.deletePermanently(space, path, params, signal);
        case "spaceFilesUploadStart": return exchange.uploadStart(space, params, signal);
        case "spaceFilesUploadStatus": return exchange.uploadStatus(space, uploadId, signal);
        case "spaceFilesUploadChunk": {
          const file = params.files?.[0]?.file;
          const bytes = file ? new Uint8Array(await file.arrayBuffer()) : params.bytes;
          check();
          return exchange.uploadChunk(space, uploadId, params.offset, bytes, { signal });
        }
        case "spaceFilesUploadCommit": return exchange.uploadCommit(space, uploadId, params.sha256, signal);
        case "spaceFilesUploadAbort": return exchange.uploadAbort(space, uploadId, signal);
        case "spaceFilesUndoRestore": return exchange.undoRestore(space, path, revisionId, params, signal);
        default: throw failure(400, "Unknown Space file operation.");
      }
    }, signal);
  }

  async function browserRoute(id, signal) {
    const route = browsers.get(id);
    if (!route) throw Object.assign(failure(403, "No Browser access."), { code: "browser-access" });
    if (!control) await reattached(signal);
    if (route.mode === "offline") throw failure(503, "Browser unavailable.");
    browserModule ??= import("./browser.js").then(m => m.browserTabs((route, options, { background = false } = {}) =>
      connectRoute(route, { control, background, ...options })));
    browser = await browserModule.catch(() => {
      browserModule = null;
      throw failure(426, "This tab opens in Nostreka on a computer.");
    });
    return route;
  }

  // Only the host of this conversation can name its tabs, and Browser checks them again.
  async function browserTab(id, view, { method, params }, signal) {
    const shown = browser?.shows(params.id);
    // The page in the tab opened another one. The host lists it for this conversation.
    if (shown && method === "threadTabOpened") return { value: await view.host.request("call", { id: view.id, method,
      params: { tab: { kind: "preview", tabId: shown }, tabId: params.tabId } }, signal) };
    if (shown) {
      const value = await browser.call(method, params, signal);
      const { change } = params;
      // The host asks for its thread's tabs for this, and then Seszat looks at Browser at once and lets the agent go on.
      if (method === "threadMediaControl" && value.changed && !change.take && change.request && view) {
        void Promise.try(() => view.host.request("call", { id: view.id, method: "threadTabOpened",
          params: { tab: { kind: "preview", tabId: shown }, tabId: shown } })).catch(() => {});
      }
      return { value };
    }
    const tab = view?.threadTabs?.find(t => t.kind === "preview" && t.tabId === params.tab?.tabId);
    const remote = tab?.remoteBrowser;
    if (!remote) return;
    const { host, environmentId } = view;
    if (view.readOnly || host.route.service !== "host" || remote.tab !== tab.tabId || remote.peer !== host.route.host) {
      throw failure(403, "Browser tab does not belong to this conversation.");
    }
    if (browserSessions !== 1) throw failure(426, "This tab opens in Nostreka on a computer.");
    if (method === "threadMediaOpen" && tab.remoteBrowserState === "expired") throw failure(410, "This remote tab has expired.");
    const route = await browserRoute(remote.browser, signal);
    if (method === "threadMediaOpen") {
      const value = await browser.open(route, remote, { view, environmentId, signal });
      if (views.get(id) === view && browsers.has(remote.browser)) return { value };
      browser.leave(viewed => viewed === view);
      throw ended();
    }
    if (method === "threadSessionClose") return { value: await browser.end(route, remote, environmentId) };
    if (method !== "threadSessionReopen") throw failure(400, "Unavailable for a Browser tab.");
    const reopened = await browser.reopen(route, remote);
    // The host looks for the new tab. An older one finds it later.
    return { value: await host.request("call", { id: view.id, method, params: { ...params, reopened } }, signal).catch(() => ({})) };
  }

  async function post(action, data, signal) {
    const { operator, contact, grant, background, archive, starts, ...body } = data;
    const view = views.get(data.id);
    if (action === "call" && /^thread(Media|Session|TabOpened)/.test(body.method)) {
      const result = await browserTab(data.id, view, body, signal);
      if (result) return result;
    }
    if (action === "call" && view?.archive && view.host.route.service === "tet" && ["prepareSend", "send", "sendOutcome"].includes(body.method)) {
      return replyToArchive(view, body, signal);
    }
    if (action === "call" && body.method === "respond" && body.params.addToChats === true && view?.host.route.service === "host") {
      const [home, other] = grants("tet");
      if (other || !home?.request || !home.nav?.homeId) throw offline();
      const { environmentId, threadId } = view;
      const { matterId, commandId } = body.params;
      const space = guidanceSpace(navigation(), { mode: "thread", environmentId, threadId });
      if (!space || view.readOnly || !threadId || body.params.threadId !== threadId) throw ended();
      const value = await callHome(home, view, space.id, "addToChats", { environmentId, threadId, matterId, commandId }, signal);
      readNavigation(home);
      if (views.get(data.id) !== view) throw ended();
      return { value };
    }
    if (action === "call" && ["createSpace", "createProject", "previewProjectMove"].includes(body.method) && view?.host.route.service === "host") {
      const [home, other] = grants("tet");
      if (other || !home?.request || !home.nav?.homeId) throw offline();
      if (body.method === "createSpace" && (view.threadId || view.readOnly || view.archive)) throw ended();
      if (view.readOnly) throw ended();
      const targetSpace = body.params?.parentId ?? lastSpace(view)?.id ?? "personal";
      const value = await callHome(home, view, targetSpace, body.method, body.params, signal);
      if (body.method !== "previewProjectMove") readNavigation(home);
      if (views.get(data.id) !== view) throw ended();
      return { value };
    }
    if (action === "call" && body.method === "setThreadProject" && view?.host.route.service === "host") {
      const [home, other] = grants("tet");
      if (other || !home?.request || !home.nav?.homeId) throw offline();
      if (!view.threadId || view.parentThreadId || view.readOnly) throw ended();
      const { environmentId, threadId } = view;
      const spaceId = lastSpace(view)?.id ?? "personal";
      const value = await home.request("setThreadProject", { spaceId, ref: { environmentId, threadId },
        projectId: body.params?.projectId ?? null }, signal);
      readNavigation(home);
      if (views.get(data.id) !== view) throw ended();
      return { value };
    }
    if (action === "call" && ["previewMove", "move"].includes(body.method) && view?.host.route.service === "host") {
      if (body.params.id !== undefined || view.readOnly) throw ended();
      const value = await moveLiveThread(body.method, view, body.params.spaceId, body.params.preview, signal);
      if (views.get(data.id) !== view) throw ended();
      return { value };
    }
    if (action === "call" && ["resolveTask", "resolveIntegrationAction"].includes(body.method) && view?.host.route.service === "host") {
      const [home, other] = grants("tet");
      if (other || !home?.request || !home.nav?.homeId) throw offline();
      const { id, approve, choice, always, uid, paused } = body.params;
      const params = body.method === "resolveTask" ? { uid, ...(paused !== undefined && { paused }) } :
        { id, approve, ...(choice !== undefined && { choice }), ...(always !== undefined && { always }) };
      const value = await callHome(home, view, "personal", body.method, params, signal);
      if (views.get(data.id) !== view) throw ended();
      return { value };
    }
    if (action === "call" && ["citedSource", "conversationLookup"].includes(body.method) && view?.host.route.service === "host") {
      const [home, other] = grants("tet");
      if (other || !home?.request || !home.nav?.homeId) throw offline();
      let value;
      if (body.method === "citedSource") value = await callHome(home, view, lastSpace(view)?.id ?? "personal", body.method, body.params, signal);
      else {
        if (!view.threadId || view.parentThreadId || view.readOnly) throw ended();
        const { environmentId, threadId } = view;
        value = await home.request("conversationLookup", { ref: { environmentId, threadId }, off: body.params.off === true }, signal);
        readNavigation(home);
      }
      if (views.get(data.id) !== view) throw ended();
      return { value };
    }
    // The computer deletes the thread, the home knows and deletes its files.
    if (action === "call" && ["threadFiles", "deleteThread"].includes(body.method) && view?.host.route.service === "host") {
      const [home, other] = grants("tet");
      const { environmentId, threadId } = view, ref = { environmentId, threadId };
      if (!threadId || view.parentThreadId || view.readOnly) throw ended();
      if (body.method === "threadFiles") {
        if (other || home?.nav?.fileDeliveryVersion !== 1) return { value: { files: [], pending: [], kept: 0 } };
        if (!home.request) throw offline();
        return { value: await home.request("threadFiles", { ref }, signal) };
      }
      const { files = [], pending = [] } = body.params;
      if (!view.host.request) throw offline();
      const value = await view.host.request(action, { ...body, id: view.id }, signal);
      if (!files.length && !pending.length) return { value };
      try { return { value: await home.request("deleteThreadFiles", { ref, files, pending }, AbortSignal.timeout(60_000)) }; }
      catch { return { value: { failed: true } }; }
    }
    // A work host has no library. The home opens a confirmed version, also while that computer is off.
    const wanted = action === "call" &&
      (["openSaved", "savedChunk"].includes(body.method) ? body.params : body.method === "previewFile" && body.params.saved);
    // Losing that computer ends its view, but the conversation stays on screen.
    const kept = wanted && !view && active();
    const thread = view ? view.host.route.service === "host" && view :
      kept && kept.id === data.id && (kept.route.mode ?? "thread") === "thread" && kept.route;
    const saved = thread?.threadId && wanted;
    if (saved) {
      const [home] = grants("tet"), preview = body.method === "previewFile";
      const shown = () => active()?.id === data.id || (view && views.get(data.id) === view);
      try {
        if (!libraryOnline() || lastSpace(thread)?.id !== saved.spaceId) throw offline();
        const chunk = body.method === "savedChunk";
        const value = await callHome(home, {}, saved.spaceId, chunk ? "savedChunk" : "openSaved",
          { id: saved.id, versionId: saved.versionId, ...(chunk && { offset: saved.offset }) }, signal);
        withheld.forget(saved);
        if (!shown()) throw ended();
        return { value };
      } catch (error) {
        // Only a library out of reach leads back to the message's copy. A deleted version stays deleted.
        withheld.note(saved, error);
        if (!preview || error.status === 413 || signal?.aborted || !shown()) throw error;
        const status = withheld.status(saved);
        if (status) throw failure(status, "This file is no longer available.");
      }
    }
    if (action === "call" && body.method?.startsWith("spaceFiles")) {
      return { value: await spaceFiles(data.id, body.method, body.params, signal) };
    }
    if (action === "call" && body.method === "scheduledTasks") {
      const { environmentId, ...params } = body.params;
      const host = executor(environmentId);
      const { request } = host;
      try {
        return { value: await request("scheduledTasks", params, signal) };
      } catch (error) {
        // A host from before this page takes the request for a conversation it doesn't know.
        if (error.status === 410 && request === host.request) {
          throw failure(426, t("Update Nostreka AI on this computer.", "Zaktualizuj Nostreka AI na tym komputerze."));
        }
        throw error;
      }
    }
    if (action === "call" && body.method === "usageLimits") {
      const results = await Promise.all(grants("host").map(async host => {
        const { request, route } = host;
        const name = names.get(route.host) || host.nav?.environments[0]?.name || route.host;
        if (!request) return [{ name, offline: true }];
        try {
          const rows = await request("usageLimits", {}, signal, true);
          if (request !== host.request || hosts.get(route.id) !== host) return [];
          return rows.map(row => ({ ...row, name }));
        } catch (error) {
          return [{ name, ...([404, 410].includes(error.status) ? { update: true } : { offline: true }) }];
        }
      }));
      return { value: results.flat() };
    }
    if (action === "call" && body.method === "peekThreads") {
      const { environmentId, threadIds } = body.params;
      const { threads, spaces, home } = navigation();
      const shown = new Set(spaces.map(s => s.id));
      if (!view || !threadIds.every(id => threads.some(t => t.environmentId === environmentId && t.threadId === id && !t.unplaced && (!home || shown.has(t.spaceId))))) throw ended();
      return { value: await executor(environmentId).request("peekThreads", { threadIds }, signal) };
    }
    if (action === "call" && body.method === "messageFiles") {
      if (!view) throw ended();
      const value = await messageFiles(body.params, signal);
      if (views.get(data.id) !== view) throw ended();
      return { value };
    }
    if (action === "search" || action === "resolve") {
      if (!view) throw ended();
      let value;
      if (action === "search") value = await search(body, signal);
      else {
        const source = contact || ["chatgpt", "backup"].includes(body.ref.source)
          ? grants("tet").find(h => h.route.host === navigation().split) : executor(body.ref.environmentId);
        if (!source?.request) throw ended();
        const request = source.request;
        value = await request("resolve", { ref: body.ref, spaceId: body.spaceId, contact }, signal);
        if (source.request !== request || (contact && !value.contact)) throw ended();
      }
      if (views.get(data.id) !== view) throw ended();
      return { value };
    }
    const host = action === "open" ? grants(serviceFor(body)).find(h => h.route.host === operator) : view?.host;
    if (!host?.request) throw action === "poll" ? ended() : offline();
    if (action === "open") {
      body.seen = host.nav?.revision;
      // A host channel has no home. Sending the placement would make its view wait for Tet.
      if (host.route.service === "host") {
        delete body.spaceId;
        delete body.spaceProjectId;
      }
    }
    // The host leaves out the lists that this tab has. An answer completes the ones named here.
    const listed = host.nav;
    if (action === "open" || action === "poll") body.have = listed?.marks;
    if (view) body.id = view.id;
    if (action === "close") {
      views.delete(data.id);
      browser?.leave(viewed => viewed === view);
      if (view.reply) closeReply(view);
    }
    const messages = ["prepareSend", "send", "askMemory", "retryMessage"];
    const fork = body.method === "forkThread";
    if (action === "call" && host.route.service === "host" && view.threadId && !view.reserved && (fork || messages.includes(body.method))) {
      await requireSpace(view, fork, signal);
      if (views.get(data.id) !== view) throw ended();
      if (!host.request) throw offline();
    }
    const request = host.request;
    if (action === "call" && body.method === "respond" && host.route.service === "host" && body.params.handoff && !body.params.dismiss) {
      if (!view.threadId || view.threadId !== body.params.threadId || view.readOnly) throw ended();
      const reservation = await reserveMove(view, body.params.environmentId, signal);
      if (request !== host.request || views.get(data.id) !== view) throw ended();
      body.params = { ...body.params, reservation };
    }
    let started;
    if (action === "call" && host.route.service === "host" &&
        (fork || body.method === "prepareSend" && !view.reserved && (view.starts || !active()?.route.threadId))) {
      // The page of a Space starts a thread through a view that is not on screen. Any other must still be the open one.
      const current = () => view.starts ? views.get(data.id) === view : active()?.id === data.id;
      if (!current()) throw ended();
      const route = view.starts ?? active().route;
      const spaceId = route.spaceId || "personal";
      // The same message again keeps the thread that was reserved for it.
      const again = !fork && body.params.repeat?.create && body.params.repeat.ref?.threadId;
      if (again && !spaceKnown(spaceId)) throw keepSpace();
      const reservedThreadId = again || await reserveThread(route, fork, signal);
      if (request !== host.request || !current()) throw ended();
      body.params = { ...body.params, reservedThreadId };
      started = fork ? lastSpace(view)?.id : spaceId;
      if (!fork) view.meant = spaceId;
    }
    // A new thread keeps to the Space it was reserved in. Without that Space its first message does not leave.
    const spaceId = view && (view.meant ?? (view.starts ?? (active()?.id === data.id ? active().route : undefined))?.spaceId ?? "personal");
    if (action === "call" && host.route.service === "host" && !view.threadId && !view.archive && !view.reserved &&
        ["send", "askMemory"].includes(body.method) && spaceId !== "personal" && (view.meant !== spaceId || !spaceKnown(spaceId))) {
      throw failure(409, keepSpace().message);
    }
    if (action === "call" && host.route.service === "host" && view.archive && messages.includes(body.method)) {
      const space = chatSpace(view);
      if (body.method !== "prepareSend" && (!space || excludesPersonalGuidance({ home: true, spaces: [space] }, { spaceId: space.id }))) {
        body.params = { ...body.params, excludePersonalGuidance: true };
      }
    } else if (action === "call" && host.route.service === "host" && grants("tet").length &&
        messages.includes(body.method) && body.method !== "prepareSend") {
      const space = view.threadId ? lastSpace(view) : undefined;
      if (space === null || (space && excludesPersonalGuidance({ home: true, spaces: [space] }, { spaceId: space.id }))) {
        body.params = { ...body.params, excludePersonalGuidance: true };
      } else if (!space) {
        if (excludesPersonalGuidance({ home: true, spaces: grants("tet").flatMap(home => home.known?.spaces ?? []) },
          { spaceId: view.threadId ? view.spaceId : spaceId })) {
          body.params = { ...body.params, excludePersonalGuidance: true };
        }
      }
    }
    // A work host has no library grant. Only the page can read the selected bytes
    // from the home and hand them to the host alongside the person's other uploads.
    if (action === "call" && host.route.service === "host" &&
        (["library", "fileSearch"].includes(body.method) || (body.method === "send" && body.params.revisions?.length))) {
      const [home, other] = grants("tet");
      if (other || !home?.request || view.readOnly ||
          home.nav?.[body.method === "fileSearch" ? "fileSearchVersion" : "fileDeliveryVersion"] !== 1) throw ended();
      const placement = () => {
        const placed = view.threadId ? lastSpace(view) : undefined;
        return placed === null ? null : placed?.parentId ?? placed?.id ?? spaceId;
      };
      const target = placement();
      if (!target) throw ended();
      const read = async (method, params) => {
        const file = await callHome(home, view, target, method, params, signal);
        if (views.get(data.id) !== view || host.request !== request || placement() !== target) throw ended();
        return file;
      };
      if (body.method !== "send") return { value: await read(body.method, body.params ?? {}) };
      const { revisions, ...params } = body.params;
      const files = [...params.files];
      for (const { itemId, revisionId, spaceId } of revisions) {
        if (target !== spaceId) throw ended();
        const { name, mime, bytes, fileRef } = await read("openSaved", { id: itemId, versionId: revisionId });
        if (!bytes || fileRef?.delivery !== "confirmed" || fileRef.spaceId !== target ||
            fileRef.itemId !== itemId || fileRef.revisionId !== revisionId) throw ended();
        files.push({ name, mime, file: new Blob([bytes], { type: mime }), reuse: { itemId, revisionId } });
      }
      body.params = { ...params, files };
    }
    const ref = action === "call" && body.method === "reference" && body.params.ref;
    const link = ref?.source === "seszat" && ref.fileId === undefined;
    let value;
    try {
      // Old links retain the original Seszat IDs. The home checks only its contact and archive.
      if (!link || host.route.service === "tet") value = await request(action, body, signal, background);
    } catch (error) {
      if (error.status === 401 || (action === "poll" && error.status === 403)) revoke(host);
      if (!link || error.status !== 404) throw error;
    }
    if (action === "call" && body.method === "respond" && body.params.reservation && value?.refused) {
      const [home] = grants("tet");
      const handoffFrom = { environmentId: view.environmentId, threadId: view.threadId };
      await home?.request?.("finishHandoff", { ...body.params.reservation, handoffFrom, arrived: false }, signal).catch(() => {});
      throw failure(409, value.refused);
    }
    // The home may leave before it lists this thread.
    const [home] = grants("tet");
    if (home && started && value?.ref) (home.placed ??= new Map()).set(threadKey(value.ref), started);
    if (link && !value) {
      if (views.get(data.id) !== view) throw ended();
      const owner = executor(ref.environmentId);
      const resolve = owner.request;
      value = await resolve("resolve", { ref }, signal);
      if (owner.request !== resolve) throw ended();
    }
    if (link && views.get(data.id) !== view) throw ended();
    if (host.request !== request) throw ended();
    if (action === "call" && body.method === "spaceStorageStatus") {
      value = await storageStatus(value, signal);
      if (views.get(data.id) !== view) throw ended();
    }
    if (body.method === "handoffOptions") value = { ...value, machines: value.machines.map(renamed) };
    if (action === "open") {
      const id = crypto.randomUUID();
      views.set(id, { host, id: value.id, spaceId: data.spaceId || "personal", parentThreadId: data.parentThreadId,
        starts: starts ? { environmentId: data.environmentId, spaceId: data.spaceId, spaceProjectId: data.spaceProjectId } : undefined,
        archive: archive ?? (["chatgpt", "backup"].includes(data.originRef?.source) ? data.originRef : undefined) });
      value.id = id;
      // Later sends keep these rules even if the home goes away first.
      if (archive) chatSpace(views.get(id));
    }
    if (action === "open" || action === "poll") {
      const fields = value.state ?? value.delta?.set;
      const current = action === "open" ? views.get(value.id) : view;
      if (fields?.moveAction) current.moveAction = fields.moveAction;
      // Each web host sees only its own conversation. Fill in the other
      // Fleet computers from this tab's authenticated navigation.
      for (const card of fields?.requests ?? []) if (card.kind === "link" && card.machines) {
        card.peerStatus ??= host.nav?.environments[0]?.peerStatus ?? "update";
        for (const other of grants("host")) {
          if (other === host) continue;
          for (const row of other.nav?.environments ?? []) {
            if (card.machines.some(m => m.environmentId === row.environmentId)) continue;
            card.machines.push({ environmentId: row.environmentId, label: names.get(other.route.host) ?? row.name,
              fleet: true, offline: !other.request || !row.ready, peerStatus: row.peerStatus ?? "update" });
          }
        }
      }
      if (fields?.threadTabs) current.threadTabs = fields.threadTabs;
      if (fields?.spaceId) current.spaceId = fields.spaceId;
      if (fields?.readOnly !== undefined) current.readOnly = fields.readOnly;
      if (fields?.threadId) current.threadId = fields.threadId;
      if (fields?.environmentId) current.environmentId = fields.environmentId;
      if (fields?.host !== undefined) fields.host = names.get(host.route.host) ?? fields.host;
      if (fields?.handoff) fields.handoff = renamed(fields.handoff);
      // `page` is only a page of the remote Browser. An older host also calls the address of a secret so.
      if (fields?.requests) fields.requests = fields.requests.map(({ page, ...card }) => ({ ...card,
        ...(page && { [card.kind === "secret" ? "site" : "page"]: page }), ...(card.machines && { machines: card.machines.map(renamed) }) }));
      if (fields?.matters) fields.matters = fields.matters.map(matter => matter.adopted ?
        { ...matter, adopted: { ...matter.adopted, host: computer(matter.thread?.environmentId, matter.adopted.host) } } : matter);
      if (value.navigation) {
        host.nav = { ...joinParts(listed, value.navigation), revision: value.revision };
        reconcileMoves();
      }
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

  // A notification was clicked while nothing is open. It leads there as soon as its computer is connected.
  function lead(route) {
    saved = { ...route };
    opening = null;
    if (client) refresh();
  }

  // The computer and the access it belongs to can have changed since the notification appeared.
  function aim() {
    const { operator, grant, contact, ...route } = saved;
    try {
      target(route);
      saved = route;
      return true;
    } catch { return false; }
  }

  function unavailable(view) {
    if (view !== active()) return;
    resetView();
    forgetSaved();
    refresh();
  }

  function refresh() {
    if (signal.aborted) return;
    const nav = navigation();
    if (active()) {
      // It led there once. Coming back later only shows the conversation.
      if (saved?.follow) saved = {};
      guidanceChanged();
      return renderNav(nav);
    }
    // Somebody is using a remote tab without a conversation. One that opened behind it would close it.
    if (opening || aside()) return;
    // A different service can finish connecting before the one that owns the saved conversation.
    let owner = saved.operator && [...hosts.values()].find(host => selected(host, saved));
    if (saved.follow && !owner?.nav && aim()) owner = [...hosts.values()].find(host => selected(host, saved));
    if (saved.operator && !owner && !saved.follow) forgetSaved();
    const ready = nav.home || nav.environments.some(row => row.ready);
    // Opening usually takes about a second. Explain the wait only when it drags on.
    if (slow !== null && (owner ? owner.request && !owner.nav : !ready && [...hosts.values()].some(host => host.request))) {
      slow ??= setTimeout(() => { slow = null; refresh(); }, 4000);
      return gate(t("Connecting…", "Łączenie…"), "");
    }
    if (saved.follow && !owner || owner && (!owner.request || !owner.nav)) {
      return gate(t("Waiting for your computer", "Czekam na połączenie z komputerem"),
        t("Your thread will open when it connects. Your draft stays in this tab.",
          "Wątek otworzy się po połączeniu. Szkic zostaje w tej karcie."), ...(ready ? [available()] : []), exit());
    }
    if (saved.mode === "space" && !grants("tet").length) {
      return gate(t("No access to Tet", "Brak dostępu do Teta"), noTetAccess(), available(), exit());
    }
    if (ready) {
      // A conversation that opens by itself closes every dialog. Someone in Fleet may be showing a
      // code to a computer or typing the passphrase, so it waits until they are done there.
      if (fleetDialogs) return void (heldOpening = true);
      if (!nav.home && !saved.operator && waitForHome !== null && grants("tet").length) {
        waitForHome ??= setTimeout(() => { waitForHome = null; refresh(); }, 2000);
        return;
      }
      const initial = nav.home ? { mode: "tet" } : {};
      const route = saved.operator || (nav.home && saved.mode === "space") ? saved : initial;
      const request = opening = open(route, { reconnect: !!saved.operator, background: true }).catch(() => {
        if (opening !== request || signal.aborted || active()) return;
        gate(t("Thread unavailable", "Wątek niedostępny"),
          t("We’ll keep trying. Your draft stays in this tab.", "Spróbujemy ponownie. Szkic zostaje w tej karcie."),
          available(), exit());
      }).finally(() => { if (opening === request) opening = null; });
    } else if (hosts.size) {
      gate(t("Waiting for your computers", "Czekam na połączenie z komputerami"),
        t("Your threads will open when a computer comes online.",
          "Wątki otworzą się, gdy któryś z komputerów będzie dostępny."),
        ...(openFleet ? [button(t("Open Fleet", "Otwórz Flotę"), () => openFleet(), "secondary")] : []),
        exit());
    } else if (client.webProfile().hosts.length === 0) {
      const actions = [];
      if (supportsNewFleet) actions.push(button(t("Move your computers", "Przenieś komputery"), () => openFleet?.("move"), "primary"));
      actions.push(button(t("Open Fleet", "Otwórz Flotę"), () => openFleet?.(), supportsNewFleet ? "secondary" : "primary"));
      if (lastOldFleets.length) actions.push(button(t("Restore the old Fleet", "Przywróć starą Flotę"), () => openFleet?.("restore"), "secondary"));
      actions.push(exit());
      gate(t("Move your computers", "Przenieś komputery"),
        t("No computers in this Fleet yet. Move your computers here or open Fleet to manage access.",
          "W tej Flocie nie ma jeszcze komputerów. Przenieś tu swoje komputery lub otwórz Flotę, żeby zarządzać dostępem."),
        ...actions);
    } else {
      // Losing the last host does not prove that the device was removed.
      denied();
    }
  }

  function selected(host, route = active()?.route) {
    return route?.operator === host.route.host && route.grant === host.route.grant &&
      serviceFor(route) === host.route.service;
  }

  function revoke(host, notify = true) {
    if (hosts.get(host.route.id) !== host) return;
    if (host.route.service === "tet") {
      navigation();
      const { known, moves, placed } = host;
      // Only where threads were, not what they were called.
      if (known) formerHomes.set(host.route.host, { moves, placed, known: { spaces: known.spaces, assignments: known.assignments,
        threads: known.threads.map(({ environmentId, threadId, spaceId }) => ({ environmentId, threadId, spaceId })) } });
    }
    hosts.delete(host.route.id);
    if (host.route.service === "storage") {
      revokedStorage.set(host.route.id, host.storageMeta);
    }
    browser?.leave(viewed => viewed.host === host);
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
    if (!host?.request || !navigable(host.route) || host.blockedUntil > Date.now()) return;
    if (host.reading) { host.changed = true; return; }
    host.reading = true;
    host.stale = false;
    const request = host.request;
    const startedAt = moveEpoch;
    void limited(async () => {
      if (request !== host.request || signal.aborted) return;
      const listed = host.nav;
      const nav = joinParts(listed, await request("navigation", { partial: !listed, have: listed?.marks }, AbortSignal.timeout(20000)));
      if (request !== host.request) return;
      host.nav = nav;
      // Threads closed long ago follow in a second read.
      if (nav.partial) host.changed = true;
      if (host.moves?.size) {
        for (const [key, entry] of host.moves) {
          if (entry.settled !== null && entry.settled <= startedAt) host.moves.delete(key);
        }
        // Remember the answer now. The home can go away before the page lists it.
        navigation();
      }
      reconcileMoves();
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
      if (document.hidden && !notifying()) host.stale = true;
      else readNavigation(host);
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

  // Keeps every computer connected while someone searches. Returns the release.
  function wake() {
    const held = [...grants("host"), ...grants("tet")].filter(host => host.request && navigable(host.route));
    for (const host of held) {
      host.users++;
      clearTimeout(host.idle);
      if (!host.channel) void connect(host, true).catch(() => {});
    }
    return () => { for (const host of held) { host.users--; park(host); } };
  }

  function connect(host, brief) {
    if (host.opening) return host.opening;
    const ready = Promise.withResolvers();
    let channel;
    const options = {
      // Opening a channel may just refresh navigation or storage status.
      control, brief, background: true,
      onopen(c) {
        if (hosts.get(host.route.id) !== host || host.channel !== c) return c.close();
        host.blockedUntil = 0;
        if (host.route.service === "storage") {
          const exchange = storageExchange(c);
          ready.resolve(exchange.hello().then(meta => {
            if (host.channel !== c || hosts.get(host.route.id) !== host) throw storageEnded();
            if (meta?.storage !== 1 || typeof meta.hostId !== "string" || !meta.hostId ||
                host.storageHostId && host.storageHostId !== meta.hostId ||
                grants("storage").some(h => h !== host && h.storageHostId === meta.hostId)) {
              host.invalid = true;
              throw failure(403, "The computer with these files could not be verified.");
            }
            host.storageHostId = meta.hostId;
            host.storageMeta = { ...meta, name: names.get(host.route.host) || meta.name || meta.hostId };
            return exchange;
          }).catch(error => {
            c.close();
            throw error;
          }));
        } else if (host.route.service === "guidance") {
          const grant = guidanceSession(c, host.route, () => hosts.get(host.route.id) === host &&
            host.channel === c && !!host.request && !document.hidden && client.unlocked);
          ready.resolve((action, call, signal) => {
            if (action !== "guidance") throw ended();
            return grant.request(call, signal);
          });
        } else ready.resolve(binaryExchange(c));
      },
      onclose(code, reason, retryAt) {
        const storage = host.route.service === "storage";
        const revoked = storage ? storageEnded() : failure(403, "Editing access ended.");
        ready.reject(code === 4003 ? revoked : offline());
        if (channel !== host.channel) return;
        // Intentional idle parking clears channel before close and keeps completed replies valid.
        host.session = null;
        host.channel = host.opening = null;
        for (const [id, view] of views) if (view.host === host) views.delete(id);
        if (signal.aborted || hosts.get(host.route.id) !== host || !host.request) return;
        if (code === 4003) return revoke(host);
        if (reason === "relay_limited") host.blockedUntil = retryAt || Date.now() + 30000;
        if (storage) return;
        const view = active();
        // The page keeps showing an open conversation and reopens it in place, unless retrying cannot help.
        if (selected(host, view?.route ?? saved) && (!view || ["relay_limited", "upgrade_required"].includes(reason))) {
          saved = view?.route ?? saved;
          host.nav = null;
          opening = null;
          resetView();
        }
        if (reason === "upgrade_required") host.blockedUntil = Infinity;
        if (reason === "upgrade_required" && !active()) {
          gate(t("Update required", "Wymagana aktualizacja"),
            t("Update Nostreka here and on the connected computer. Your draft stays in this tab.",
              "Zaktualizuj Nostrekę tutaj i na połączonym komputerze. Szkic zostaje w tej karcie."), retry(host), exit());
        } else if (reason === "relay_limited" && !active()) {
          gate(t("Relay limit reached", "Wyczerpano limit transferu"),
            t("Try a direct connection on another network. Your draft stays in this tab.",
              "Spróbuj bezpośredniego połączenia w innej sieci. Szkic zostaje w tej karcie.") +
              (retryAt ? t(" Retry at ", " Ponów o ") + date(retryAt) + "." : ""), retry(host), exit());
        } else refresh();
        retryHost(host);
      },
    };
    channel = connectRoute(host.route, options);
    if (host.request && channel.active !== false) {
      host.session = Symbol();
      host.channel = channel;
      host.opening = ready.promise;
    } else {
      channel.close();
      ready.reject(offline());
    }
    return ready.promise;
  }

  function service(host) {
    return async function request(action, body, requestSignal, background = false) {
      requestSignal?.throwIfAborted();
      if (request !== host.request || hosts.get(host.route.id) !== host) throw ended();
      const brief = ["navigation", "search", "resolve", "usageLimits"].includes(action);
      clearTimeout(host.idle);
      host.users++;
      try {
        if (!control) await reattached(requestSignal);
        const opening = connect(host, brief);
        const invoke = await opening;
        if (request !== host.request || opening !== host.opening) throw ended();
        if (!background && !["navigation", "hostLoad", "poll", "close"].includes(action) && body.op !== "list" &&
            !["spaceStorageStatus", "spaceStorageBindings", "spaceFilesUploadStatus", "sendOutcome"].includes(body.method)) {
          host.channel.recordUse?.();
        }
        if (action === "search") return { session: host.session, value: await invoke(action, body, requestSignal) };
        if (!brief && host.channel.binary && action === "open") host.channel.relayOnly(false);
        return await invoke(action, body, requestSignal);
      } finally {
        host.users--;
        park(host);
      }
    };
  }

  // Settings channels never enter navigation, search or the conversation request path.
  function syncManagement(routes) {
    management.clear();
    for (const route of routes) {
      if (route.service === "manage" && route.web && route.sessionManage === 1) management.set(route.id, route);
    }
    for (const [channel, id] of panels) {
      if (management.get(id)?.mode !== "control") channel.close();
    }
    if (!signal.aborted) for (const update of settings) update();
  }

  // Without an answer the single field opens every Fleet.
  const phraseKind = (stop, fleetId) => client.phraseKind(stop, undefined, fleetId).catch(() => "own");
  const computers = {
    signal,
    subscribe(update, signal) {
      settings.add(update);
      signal.addEventListener("abort", () => settings.delete(update), { once: true });
    },
    get supported() { return sessionManage === 1; },
    list() {
      return client.webProfile().hosts.filter(h => !client.isContactOnly(h.id) && (h.manage || h.services.some(s => s === "host" || s === "tet")))
        .map(({ id, name, manage }) => {
          const route = management.get(manage);
          return { id, name, route: route && { id: route.id, offline: route.mode !== "control" } };
        });
    },
    phraseKind,
    async confirm(phrase, attempt) {
      const stop = AbortSignal.any([signal, attempt]);
      const routes = await client.confirmWeb(phrase, stop);
      stop.throwIfAborted();
      ++revision;
      names = new Map(client.webProfile().hosts.map(h => [h.id, h.name]));
      syncManagement(routes);
      verify();
      await saveDevice(client, trusted, signal, true);
      if (trusted) localStorage.setItem("nostreka.scope." + client.id, String(Date.now()));
    },
    get authorized() { return client.authorized; },
    proof(id, challenge) {
      const route = management.get(id);
      if (!route) throw ended();
      return client.managementProof(route, challenge);
    },
    open(id, stop, lost) {
      return new Promise((resolve, reject) => {
        stop.throwIfAborted();
        const route = management.get(id);
        if (!route || !control?.active) throw offline();
        const channel = connectRoute(route, {
          control, background: true, onopen: resolve,
          onclose() {
            panels.delete(channel);
            reject(offline());
            if (!stop.aborted) lost();
          },
        });
        panels.set(channel, id);
        stop.addEventListener("abort", () => channel.close(), { once: true });
      });
    },
  };

  const browserAccess = () => JSON.stringify([browserSessions, ...[...browsers.values()].map(r => r.id).sort()]);

  function sync(routes, refreshAll) {
    syncManagement(routes);
    browsers = new Map(routes.filter(r => r.service === "browser").map(r => [r.host, r]));
    const access = browserAccess();
    if (shownAccess && access !== shownAccess) browsersChanged();
    shownAccess = access;
    browser?.sync(routes);
    const granted = routes.filter(r => navigable(r) || (r.service === "storage" && !revokedStorage.has(r.id)) ||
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
      host.request ??= route.service === "storage" ? storageService(host) : service(host);
      if (navigable(route) && (!connected || !host.nav || host.stale || refreshAll && !selected(host))) readNavigation(host);
    }
    control?.subscribe(granted.filter(navigable).map(r => r.id));
    refresh();
  }

  function changed(source) {
    if (source !== control || signal.aborted) return;
    if (watching) dirty = true;
    else {
      clearTimeout(timer);
      timer = setTimeout(watch, 40);
    }
  }

  const replacementMessage = () => t("A new Fleet was started on your account", "Na Twoim koncie założono nową Flotę");
  function updateReplacementNotice(replacement) {
    if (typeof document !== "object" || typeof notice !== "function") return;
    if (replacement) {
      if (dismissedReplacement !== replacement.at && lastReplacement?.at !== replacement.at) {
        notice(replacementMessage(), button(t("It wasn’t me", "To nie ja"), () => openFleet?.("notme"), "danger"));
        const bar = document.querySelector("#notice");
        bar?.lastElementChild?.addEventListener("click", () => { dismissedReplacement = replacement.at; }, { once: true });
      }
      lastReplacement = replacement;
    } else if (lastReplacement) {
      lastReplacement = null;
      withdraw(replacementMessage());
    }
  }

  // Only the passphrase can finish some updates, and a saved session never asks for it by itself.
  let phraseNeeds = [], phraseShown = "";
  const phraseLater = "nostreka.phrase.later";
  function updatePhraseNotice(needs) {
    if (typeof document !== "object" || typeof notice !== "function") return;
    phraseNeeds = needs;
    const text = phraseReason(needs, t);
    if (text === phraseShown) return;
    if (phraseShown) withdraw(phraseShown);
    phraseShown = text;
    if (!text) return localStorage.removeItem(phraseLater);
    if (localStorage.getItem(phraseLater) === String(needs)) return;
    notice(text, button(t("Enter passphrase", "Wpisz frazę"), () => openFleet?.("phrase"), "accent"));
    document.querySelector("#notice")?.lastElementChild?.addEventListener("click",
      () => localStorage.setItem(phraseLater, String(needs)), { once: true });
  }

  async function watch() {
    clearTimeout(timer);
    if (watching) { dirty = true; return; }
    const current = ++revision;
    watching = true;
    let delay = 3000;
    try {
      if (trusted && localStorage.getItem(browserSlot) !== client.id) return end();
      const status = await client.status(signal, { sessionManage: 1 });
      if (signal.aborted || current !== revision) return;
      const routes = await client.routes(status).catch(() => { if (current === revision) end(); });
      if (signal.aborted || current !== revision) return;
      if (!routes.some(navigable) && client.webProfile().hosts.length > 0 || routes.some(r => !r.web ||
          r.expires <= Date.now() || r.service === "guidance" && !r.expires)) return end();
      supportsNewFleet = status.newFleet === 1;
      lastOldFleets = status.oldFleets ?? [];
      updateReplacementNotice(status.replacement);
      updatePhraseNotice(status.sessionManage === 1 ? client.phraseNeeds(status, routes) : []);
      const initial = !control;
      if (!control) {
        const info = await client.attach(signal);
        if (signal.aborted || current !== revision) return;
        const endpoint = await attachControl(location.origin, info, {
          signal, web: true, sessionManage: 1, onchange: changed,
          onhint(id, source) {
            const host = hosts.get(id);
            if (source !== control || !host || !navigable(host.route) || selected(host)) return;
            // Read a hidden tab's changes once, when someone looks at it again, unless it sends notifications.
            if (document.hidden && !notifying()) host.stale = true;
            else readNavigation(host);
          },
          onwaiting() { refresh(); },
          onlost(code, source) {
            if (source !== control || signal.aborted) return;
            if (code === 4003) return end();
            detached();
          },
        });
        if (signal.aborted || current !== revision) return endpoint.close();
        control = endpoint;
        attached.resolve();
      }
      if (control && !control.waiting && control.version !== status.version) dirty = true;
      ({ sessionManage, browserSessions } = status);
      sync(routes, initial);
      delay = Math.min(20_000, ...routes.filter(r => r.expires).map(r => r.expires - Date.now()));
    } catch (error) {
      if (signal.aborted || current !== revision) return;
      if (error.code === "revoked" || [409, 410].includes(error.status)) return end();
      if ([401, 403].includes(error.status)) {
        disconnect();
        return denied();
      }
      if (error.status === 426) {
        stop();
        return gate(t("Update required", "Wymagana aktualizacja"),
          t("Reload to use the latest version.", "Odśwież stronę, aby użyć najnowszej wersji."), retry());
      }
      if (!active() && !aside()) gate(t("Can’t reach Connect", "Brak połączenia z Connect"),
        t("Check your connection. We’ll keep trying.", "Sprawdź połączenie z siecią. Spróbujemy ponownie."), exit());
    } finally {
      watching = false;
      if (!signal.aborted && (dirty || current === revision && (!document.hidden || !control))) {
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
      window.addEventListener("pagehide", () => {
        try {
          if (!trusted && client?.id && typeof markTemporaryTabHidden === "function") {
            markTemporaryTabHidden(client.id);
          }
        } finally {
          stop();
        }
      }, { once: true });
      const tabs = new BroadcastChannel("nostreka.sign-out");
      signal.addEventListener("abort", () => tabs.close(), { once: true });
      tabs.onmessage = end;
      window.addEventListener("storage", event => {
        if (!trusted || !client) return;
        if ((event.key === browserSlot || event.key === null) &&
            localStorage.getItem(browserSlot) !== client.id) return end();
        if (event.key === "nostreka.scope." + client.id && !client.canManageFleet && typeof loadDevice === "function") {
          const current = client;
          void loadDevice(current.id, true).then(async profile => {
            if (!profile?.hosts || signal.aborted || client !== current || client.canManageFleet) return;
            const next = await current.constructor.restore(profile.credentials);
            await next.resumeWeb(profile.hosts, signal);
            if (signal.aborted || client !== current || client.canManageFleet) { next.lock(); return; }
            client = next;
            names = new Map(profile.hosts.map(h => [h.id, h.name]));
            verify();
          }).catch(() => {});
        }
      }, { signal });
      const access = await device(gate, signal);
      if (!access || signal.aborted) return;
      ({ client, names, trusted } = access);
      saved = saved?.follow ? saved : restore(client.id);
      // A hidden tab keeps its channels, so coming back shows the conversation at once.
      // Withdrawal still closes them right away, and every return checks the grants.
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) return;
        awake();
        verify();
      }, { signal });
      window.addEventListener("online", () => control?.probe(3000), { signal });
      const clock = setInterval(awake, 15_000);
      signal.addEventListener("abort", () => clearInterval(clock), { once: true });
      if (document.hidden) return;
      await watch();
    } catch (error) {
      if (signal.aborted) return;
      if (error.code === "revoked" || [409, 410].includes(error.status)) return end();
      if (error.code === "unauthorized") return denied();
      if (error.code === "no-fleet-host") {
        return gate(t("No computer to connect yet", "Nie ma jeszcze komputera do połączenia"), "", retry(), exit());
      }
      if (["SecurityError", "QuotaExceededError", "InvalidStateError"].includes(error.name)) {
        return gate(t("Browser storage unavailable", "Brak dostępu do pamięci przeglądarki"),
          t("Allow this site to save data and try again.",
            "Zezwól tej stronie na zapis danych i spróbuj ponownie."), retry());
      }
      if (error.status === 403) {
        stop();
        return gate(t("Computer not verified", "Komputer niezweryfikowany"),
          t("Check the computer’s key and your access before trying again.",
            "Sprawdź klucz komputera i uprawnienia przed ponowną próbą."), retry());
      }
      gate(t("Couldn’t open Nostreka AI", "Nie udało się otworzyć Nostreki AI"),
        t("Check your connection and try again.", "Sprawdź połączenie z siecią i spróbuj ponownie."), retry(), exit());
    }
  }
  async function hostLoad(routeId, signal) {
    const host = hosts.get(routeId);
    if (!client?.unlocked || !["host", "tet", "storage"].includes(host?.route.service) || !host.request || document.hidden) return null;
    const value = await host.request("hostLoad", {}, signal).catch(() => null);
    return client.unlocked && hosts.get(routeId) === host && host.request && !document.hidden ? value : null;
  }
  async function syncSessionRoutes(stop) {
    if (!client?.canManageFleet) return;
    const routes = await client.syncSessionRoutes(stop).catch(() => null);
    if (!routes || signal.aborted) return;
    ++revision;
    names = new Map(client.webProfile().hosts.map(h => [h.id, h.name]));
    syncManagement(routes);
    verify();
    await saveDevice(client, trusted, signal, true).catch(() => {});
    if (trusted) localStorage.setItem("nostreka.scope." + client.id, String(Date.now()));
  }
  async function switchClient(next) {
    disconnect();
    client.lock();
    client = next;
    signal.addEventListener("abort", () => next.lock(), { once: true });
    names = new Map(next.webProfile().hosts.map(h => [h.id, h.name]));
    if (!trusted) await claimTemporaryTab(next.id, signal, { fresh: true });
    saved = restore(client.id);
  }

  // Keep the current browser or tab credential in its slot until the replacement is saved.
  async function signInForNewFleet(attempt, openSignIn) {
    const stop = AbortSignal.any([signal, attempt]);
    const previous = client;
    // Even if the dialog closes during begin(), get the handle needed to cancel the link.
    const pending = await Connect.begin(location.origin, browserName(), signal);
    const cancel = () => void pending.cancel().catch(() => {});
    if (stop.aborted) {
      cancel();
      throw stop.reason;
    }
    stop.addEventListener("abort", cancel, { once: true });
    openSignIn(pending.signIn.url);
    while (true) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      stop.throwIfAborted();
      const result = await pending.status(stop).catch(error => {
        if (stop.aborted || error.status && error.status < 500) throw error;
        return null;
      });
      if (!result) continue;
      const { status } = result;
      if (status === "pending") break;
      if (status !== "sign-in") throw failure(410);
    }
    return async (phrase, kind) => {
      const next = await pending.startNewFleet(phrase, kind, {
        session: "web",
        save: created => replaceDevice(created, trusted, previous.id, stop),
      }, stop);
      stop.removeEventListener("abort", cancel);
      signal.throwIfAborted();
      await switchClient(next);
      verify();
      // Clearing the old view closed its dialogs. Open the code on the new session.
      const code = await next.showMoveCode(phrase, signal).catch(() => null);
      if (!signal.aborted && client === next) openFleet("move", { code, kind });
    };
  }

  const fleet = {
    signal,
    signInForNewFleet,
    hold() {
      fleetDialogs++;
      return () => {
        fleetDialogs--;
        if (fleetDialogs || !heldOpening) return;
        heldOpening = false;
        refresh();
      };
    },
    origin: typeof location === "object" ? location.origin : "",
    selfId: () => client?.id,
    trusted: () => trusted,
    canManage: () => !!client?.canManageFleet,
    authorized: () => !!client?.authorized,
    supported: () => sessionManage === 1,
    phraseNeeds: () => phraseNeeds,
    lockLabel,
    leave,
    knownNames: () => new Map(names),
    subscribe(update, stop) {
      settings.add(update);
      stop.addEventListener("abort", () => settings.delete(update), { once: true });
    },
    status: stop => client.status(stop, { sessionManage: 1 }),
    refresh: () => client.refreshFleet(),
    phraseKind,
    async unlock(phrase, attempt) {
      const stop = AbortSignal.any([signal, attempt]);
      const before = new Set(client.webProfile().hosts.map(h => h.id));
      let changed = false;
      if (client.canManageFleet) {
        const res = await client.confirmFleet(phrase, stop);
        changed = !!res.changed;
        await syncSessionRoutes(stop);
      } else {
        const routes = await client.confirmWeb(phrase, stop);
        stop.throwIfAborted();
        ++revision;
        names = new Map(client.webProfile().hosts.map(h => [h.id, h.name]));
        syncManagement(routes);
        verify();
        await saveDevice(client, trusted, signal, true);
        if (trusted) localStorage.setItem("nostreka.scope." + client.id, String(Date.now()));
      }
      const after = client.webProfile().hosts;
      const added = after.filter(h => !before.has(h.id)).map(h => h.name);
      return { changed, added };
    },
    inspectHost: id => client.inspectFleetHost(id),
    async addHost(input, stop) {
      const result = await client.addFleetHost(input);
      await client.grantComputers(input.id).catch(() => {});
      await client.reconcileFleetRoles().catch(() => {});
      await syncSessionRoutes(stop);
      return result;
    },
    async setDevice(id, meta) {
      const result = await client.setFleetDevice(id, meta);
      if (names.has(id) && meta.name) names.set(id, meta.name);
      for (const update of settings) update();
      return result;
    },
    async removeDevice(id, stop) {
      const result = await client.removeFleetDevice(id);
      await syncSessionRoutes(stop);
      return result;
    },
    async removeComputer(id, stop) {
      await client.removeComputer(id);
      await client.removeFleetDevice(id);
      await syncSessionRoutes(stop);
    },
    fleetStatus: async () => client.fleetStatus(),
    setStun: enabled => client.setStun(enabled),
    async saveRoles(changes, stop) {
      await client.saveFleetRoles(changes);
      const roles = await client.reconcileFleetRoles();
      await syncSessionRoutes(stop);
      return roles;
    },
    async reconcileRoles(stop) {
      const roles = await client.reconcileFleetRoles();
      await syncSessionRoutes(stop);
      return roles;
    },
    async saveBrowserAccess(changes, stop) {
      await client.saveBrowserAccess(changes);
      await syncSessionRoutes(stop);
    },
    personContacts: () => client.personContacts(),
    withdrawPerson: id => client.withdrawPerson(id),
    async showMoveCode(phrase, attempt) {
      const stop = AbortSignal.any([signal, attempt]);
      if (!client.canManageFleet) await fleet.unlock(phrase, stop);
      return client.showMoveCode(phrase, stop);
    },
    async checkMoves(attempt) {
      const stop = AbortSignal.any([signal, attempt]);
      const res = await client.checkMoves(stop);
      if (res.moved?.length) {
        names = new Map(client.webProfile().hosts.map(h => [h.id, h.name]));
        await saveDevice(client, trusted, signal, true).catch(() => {});
        if (trusted) localStorage.setItem("nostreka.scope." + client.id, String(Date.now()));
        verify();
        for (const update of settings) update();
      }
      return res;
    },
    nextMoveCode: () => client.nextMoveCode(),
    hideMoveCode: () => client.hideMoveCode(),
    async restoreFleet(phrase, oldFleetId, attempt, otherComputers = 0) {
      const stop = AbortSignal.any([signal, attempt]);
      const previous = client;
      const movedInCurrent = Math.max(previous.webProfile().hosts.length, otherComputers);
      const next = await client.restoreFleet(phrase, oldFleetId, {
        session: "web",
        save: created => replaceDevice(created, trusted, previous.id, stop),
      }, stop);
      stop.throwIfAborted();
      const switched = next !== previous;
      const message = t("Old Fleet restored.", "Przywrócono starą Flotę.") +
        (switched && movedInCurrent > 0
          ? t(` Computers still in the new one: ${movedInCurrent}. Move them back.`,
            ` Komputery w nowej: ${movedInCurrent}. Przenieś je z powrotem.`)
          : "");
      if (switched) {
        await switchClient(next);
        if (typeof document === "object" && typeof notice === "function") notice(message);
      }
      verify();
      for (const update of settings) update();
      return { switched, message };
    },
    hostLoad(hostId, stop) {
      const match = [...hosts.values()].find(h => h.route.host === hostId &&
        ["host", "tet", "storage"].includes(h.route.service) && h.request);
      return match ? hostLoad(match.route.id, stop) : Promise.resolve(null);
    },
  };
  function guidanceAccess(state) {
    const view = active();
    const nav = navigation();
    const [contact] = grants("tet");
    const work = state.mode === "thread" && !state.parentThreadId && !state.recordKind;
    if (!client?.unlocked || !contact || !view ||
        view.route.originRef || view.route.environmentId !== state.environmentId || state.readOnly ||
        contact.route.expires <= Date.now()) return;
    if (!contact.request || !contact.nav) {
      const cached = state.guidanceAccess;
      if (cached?.contactId !== contact.route.id) return;
      if (!cached.direct && document.hidden) return;
      if (work ? cached.workEnvironmentId !== state.environmentId || cached.workThreadId !== state.threadId :
          state.mode !== "tet" || state.spaceId !== cached.spaceId || !selected(contact)) return;
      if (!cached.grant || cached.direct || hosts.get(cached.grant)?.route.expires > Date.now()) return { ...cached, offline: true };
      return;
    }
    if (!nav.homeId || !(work || state.mode === "tet" && state.contactOnly && selected(contact) && nav.homeId === state.environmentId)) return;
    const placed = guidanceSpace(nav, state);
    // A thread in any active Space follows the Rules & Skills of Personal.
    const space = work ? placed && nav.spaces.find(s => s.id === "personal") : placed;
    if (!space) return;
    // Tet access is enough for a current home. An older one needs a separate 30-minute grant per Space.
    const direct = contact.nav.guidance === true;
    if (!direct && document.hidden) return;
    const editor = direct ? contact : grants("guidance").find(({ route: r }) => r.host === contact.route.host &&
      r.device === contact.route.device && r.tetRouteId === contact.route.id &&
      r.expires <= (contact.route.expires ?? Infinity) && r.expires > Date.now() &&
      r.guidance.homeEnvironmentId === nav.homeId && r.guidance.spaceId === space.id);
    return { host: names.get(contact.route.host), space: space.name, spaceId: space.id, homeId: nav.homeId,
      contactId: contact.route.id, threadId: nav.contact?.threadId,
      ...(work && { workEnvironmentId: state.environmentId, workThreadId: state.threadId }),
      ...(direct && { direct: true }),
      grant: editor?.route.id, ready: !!editor?.request, offline: !!editor && !editor.request };
  }
  async function changeGuidance(view, state, passphrase) {
    const access = guidanceAccess(state);
    if (active() !== view || !access || access.direct || access.contactId !== state.guidanceAccess?.contactId ||
        access.spaceId !== state.guidanceAccess.spaceId || access.grant !== state.guidanceAccess.grant) throw ended();
    if (access.grant) {
      await client.revoke(access.grant);
      const current = hosts.get(access.grant);
      if (current) revoke(current);
    } else {
      await client.allowTabGuidance(passphrase, { tetRouteId: access.contactId,
        homeEnvironmentId: access.homeId, spaceId: access.spaceId }, view.controller.signal);
    }
    if (active() !== view) throw ended();
    await watch();
  }
  // A work channel never receives Tet credentials or the owner's private preview.
  async function contactGuidance(view, state, method, params) {
    const access = guidanceAccess(state);
    function check() {
      const current = guidanceAccess(state);
      if (view !== active() || !current || current.contactId !== state.guidanceAccess?.contactId ||
          current.spaceId !== state.guidanceAccess.spaceId) throw ended();
    }
    check();
    const route = { mode: "tet", spaceId: access.spaceId };
    target(route);
    const signal = view.controller.signal;
    const { value: { id } } = await post("open", route, signal);
    try {
      check();
      const { value } = await post("call", { id, method, params }, signal);
      check();
      return value;
    } finally { post("close", { id }).catch(() => {}); }
  }
  async function guidance(view, state, method, params) {
    const access = guidanceAccess(state);
    const routeId = access?.grant;
    const host = hosts.get(routeId);
    const request = host?.request;
    if (!routeId || !host || view !== active() || routeId !== state.guidanceAccess?.grant ||
        !!access.direct !== !!state.guidanceAccess?.direct ||
        params.environmentId !== state.environmentId || params.spaceId !== state.guidanceAccess.spaceId ||
        params.instanceId !== undefined) throw failure(403, "Editing access ended.");
    if (!request || access.offline) throw offline();
    const { environmentId, instanceId, spaceId, ...fields } = params;
    const gitMethods = [
      "listGitSources", "attachGitSource", "updateGitSourceScope", "refreshGitSource", "detachGitSource",
    ];
    if (gitMethods.includes(method) && spaceId !== "personal") {
      throw failure(403, "Git repository sources are only available in Personal.");
    }
    const passthroughMethods = [
      "editGuidance", "undoGuidance", "resolveGuidanceProposal",
      ...gitMethods,
    ];
    const call = {
      method,
      spaceId,
      params: passthroughMethods.includes(method)
        ? fields
        : { context: fields.context, ...(fields.guidanceFormat !== undefined ? { guidanceFormat: fields.guidanceFormat } : {}) },
    };
    if (access.direct) {
      const value = await request("guidance", call, view.controller.signal);
      const latest = guidanceAccess(state);
      if (active() !== view || latest?.grant !== routeId || !latest.direct || request !== host.request) throw ended();
      return value;
    }
    const { status, data } = await request("guidance", call, view.controller.signal);
    const latest = guidanceAccess(state);
    if (active() !== view || latest?.grant !== routeId || latest.direct || request !== host.request) throw ended();
    if (status !== 200) throw failure(status, data.error);
    return data.value;
  }
  // The grant of this session names the default Browser. One from an older Nostreka names none until the owner next enters the Fleet passphrase.
  const browserNames = () => {
    const list = [...browsers].map(([id, route]) => ({ id, name: "Browser " + id.slice(0, 8),
      opens: route.browser?.placement === "open" }));
    if (list.length && !list.some(row => row.opens)) list[0].opens = true;
    return list;
  };
  // An older Connect gives no web page access, so there is nothing to offer.
  const signIns = () => browserSessions === 1 ? {
    browsers: browserNames(),
    async call(id, action, target) {
      const route = await browserRoute(id);
      return browser.signIns(route, action, target);
    },
  } : undefined;
  async function onBrowser(id, run) {
    const route = await browserRoute(id, signal);
    const value = await run(route);
    // Access can end while Browser answers.
    if (browsers.get(id)?.id !== route.id) throw Object.assign(failure(403, "No Browser access."), { code: "browser-access" });
    return value;
  }
  // The computer that runs the agents of a thread, as Browser knows it.
  const threadTarget = (environmentId, threadId) =>
    ({ peer: executor(environmentId).route.host, environment: environmentId, thread: threadId });
  // A page watched outside a conversation needs no work host. Browser checks this device by itself.
  const watcher = {};
  const remoteTabs = () => browserSessions === 1 ? {
    browsers: browserNames(),
    list: (id, background = false) => onBrowser(id, route => browser.catalog(route, { background })),
    closeUnused: (id, pages) => onBrowser(id, route => browser.closeUnused(route, pages)),
    capabilities: (id, background = false) => onBrowser(id, route => browser.capabilities(route, { background })),
    personal: (id, url, ref) => onBrowser(id, route => browser.personal(route, url, ref)),
    invite: (id, tab, target, ref) => onBrowser(id, route => browser.invite(route, tab, target, ref)),
    end: (id, { remote, environmentId }) => onBrowser(id, route => browser.end(route, remote, environmentId)),
    reopen: (id, { remote }) => onBrowser(id, route => browser.reopen(route, remote)),
    open: (id, { remote, environmentId }, stop) =>
      onBrowser(id, route => browser.open(route, remote, { view: watcher, environmentId, signal: stop })),
    media: (method, params) => browser.call(method, params),
    places(tabs) {
      const nav = navigation();
      return tabs.map(tab => remoteTabPlace(tab, grants("host"), grants("tet"), nav));
    },
    threadTarget,
    // Threads that an agent can be invited in now. One in a hidden Space has no title here.
    threads() {
      const { threads, environments, spaces } = navigation();
      return threads.flatMap(row => {
        const { environmentId, title } = row, threadId = row.threadId ?? row.liveThreadId;
        const computer = environments.find(e => e.environmentId === environmentId);
        if (!threadId || !title || !computer?.ready || row.archived || row.settled || row.scheduledInBackground || row.hiddenHelper || row.unplaced) return [];
        return [{ environmentId, threadId, title, date: row.date, computer: computer.name, space: spaces.find(s => s.id === row.spaceId) }];
      });
    },
  } : undefined;
  return { start, post, wake, target, resume: refresh, browserAccess, signIns, remoteTabs, leave, lockLabel, unavailable, lead, navigation, hostLoad, guidance, computers, fleet,
    replyHost, homeGrant: () => grants("tet")[0]?.route.grant, spaceOf: archive => historyRow(archive)?.spaceId,
    defaultHost: () => defaultHost(client.id, trusted),
    saveDefaultHost: environmentId => saveDefaultHost(client.id, trusted, environmentId),
    threadView(threadId) {
      const { last, threads } = threadViews(client.id, trusted);
      return threads.get(threadId) ?? last ?? false;
    },
    saveThreadView: (...choice) => saveThreadView(client.id, trusted, ...choice),
    choice: name => choices(client.id, trusted)[name] ?? null,
    saveChoice: (name, value) => saveChoice(client.id, trusted, name, value),
    // Until its first reply, a granted computer can still turn out to be the chosen one.
    connecting: () => grants("host").some(host => host.request && !host.nav),
    interrupted: () => !!control?.waiting,
    threadSources() {
      const all = [...grants("tet"), ...grants("host")];
      return { loading: all.some(host => host.request && !host.nav),
        offline: [...new Set(all.filter(host => !host.request).map(({ route, nav }) =>
          names.get(route.host) || nav?.environments[0]?.name || route.host))] };
    },
    readSpaceFileStream: (id, params, signal) => spaceFiles(id, "spaceFilesReadStream", params, signal),
    uploadSpaceFileChunk: (id, params, signal) => spaceFiles(id, "spaceFilesUploadChunk", params, signal),
    previewMove: (ref, to, signal) => moveLiveThread("previewMove", ref, to, undefined, signal),
    move: (ref, to, preview, signal) => moveLiveThread("move", ref, to, preview, signal),
    libraryOnline, guidanceAccess, changeGuidance, phraseKind: () => phraseKind(), contactGuidance, dictates, findVoices, dictation, dictate, trusted: () => trusted };
}

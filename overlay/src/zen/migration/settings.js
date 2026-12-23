// SPDX-License-Identifier: MPL-2.0
// Nostreka's sections of about:preferences. The page decides which one is visible.

const { phrase } = ChromeUtils.importESModule("resource:///modules/NostrekaConnect.sys.mjs");
const { guidanceAccess, manageGuidance } = ChromeUtils.importESModule("resource:///modules/NostrekaGuidance.sys.mjs");
const Nostreka = ChromeUtils.importESModule("resource:///modules/Nostreka.sys.mjs");
const win = () => window.browsingContext.topChromeWindow;
const contextForTab = () => Nostreka.settingsContext(window.browsingContext.embedderElement);

const Hosts = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
const { sync, statusTopic, guidanceRevokedTopic } = ChromeUtils.importESModule("resource:///modules/NostrekaSync.sys.mjs");

const get = id => document.getElementById(id);
const pl = /^pl\b|-PL$/i.test(navigator.language);
const locale = pl ? "pl" : "en";
const t = (english, polish) => pl ? polish : english;
const collections = { bookmarks: t("Bookmarks", "Zakładki"), history: t("Browsing history", "Historia przeglądania") };
const serviceNames = {
  host: t("Conversations and agents", "Rozmowy i agenci"), tet: "Tet",
  tools: t("Tools for Tet", "Narzędzia dla Teta"),
  browser: t("Remote browser", "Zdalna przeglądarka"),
  storage: t("Space files", "Pliki Spaces"),
  manage: t("Host management", "Zarządzanie komputerem"),
  guidance: t("Sync Rules, Skills and Tasks with Tet home",
      "Synchronizuj Zasady, Umiejętności i Zadania z domem Teta"),
};

function element(tag, value) {
  const item = document.createElementNS("http://www.w3.org/1999/xhtml", tag);
  if (value) item.textContent = value;
  return item;
}

function message(id, value, isError = false) {
  const node = get(id);
  node.classList.toggle("error", isError);
  if (node.textContent !== value) node.textContent = value;
}

function button(label, action) {
  const control = element("button", label);
  control.type = "button";
  control.addEventListener("click", action);
  return control;
}

function option(label, value) {
  const item = element("option", label);
  item.value = value;
  return item;
}

function icon(kind) {
  const paths = {
    fleet: "M4 3h16v6H4zM4 15h16v6H4zM8 6h1m-1 12h1M12 9v6",
    providers: "M8 3v5m8-5v5M5 8h14v3a7 7 0 0 1-14 0zM12 18v4",
    integrations: "M9 15l6-6m-5-3 2-2a5 5 0 0 1 7 7l-2 2m-3 5-2 2a5 5 0 0 1-7-7l2-2",
    usage: "M4 20V4m0 16h16M9 16v-4m5 4V6m5 10V9",
    models: "M12 2 2 7l10 5 10-5zM2 12l10 5 10-5M2 17l10 5 10-5",
    guidance: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
    mcp: "M3 8h18v12H3zM9 8V4h6v4M3 13h6m6 0h6M9 11h6v4H9z",
    scheduled: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2",
    storage: "M3 5h18v6H3zM3 13h18v6H3zM7 8h.2M7 16h.2",
    computer: "M2 4h20v13H2zM12 17v4m-5 0h10",
    browser: "M4 5h16v12H4zM2 20h20",
    globe: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2c-6 5-6 15 0 20 6-5 6-15 0-20",
    ok: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M7 12l3 3 7-7",
    warning: "M12 2 1 21h22zM12 9v5m0 3v.5",
    mobile: "M7 2h10v20H7zM11 19h2",
    storage: "M3 5q9-5 18 0v14q-9 5-18 0zM3 5q9 5 18 0M3 12q9 5 18 0",
  };
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[kind] ?? paths.fleet);
  svg.append(path);
  return svg;
}

export const sections = {
  integrations: t("Integrations", "Integracje"),
  fleet: t("Fleet", "Flota"),
  providers: t("Providers", "Dostawcy"),
  usage: t("Limits & usage", "Limity i zużycie"),
  models: t("Models (Auto)", "Modele (Auto)"),
  guidance: t("Rules & Skills", "Zasady i umiejętności"),
  mcp: t("MCP & Tools", "MCP i narzędzia"),
  scheduled: t("Scheduled tasks", "Zaplanowane zadania"),
  storage: t("Threads & storage", "Wątki i miejsce na dysku"),
  computer: t("This computer & Sync", "Ten komputer i Sync"),
};
export const viewOf = id => "pane" + id[0].toUpperCase() + id.slice(1);

export function start() {
  const controller = new AbortController();
  const panels = Object.keys(sections).map(id => get("panel-" + id));
  for (const [id, label] of Object.entries(sections)) get("panel-" + id).querySelector("h1").textContent = label;
  // The page hides whatever it does not know among its sections, so these two live elsewhere.
  document.body.append(get("confirmAccess"));
  panels[0].prepend(get("status"));
  get("confirmAccess").hidden = get("status").hidden = false;
  for (const root of [...panels, get("confirmAccess")]) {
    root.lang = locale;
    for (const node of root.querySelectorAll("[data-pl]")) node.textContent = t(node.textContent, node.dataset.pl);
  }
  // The open section. Search results keep the last one, and a browser section leaves none.
  let shown;
  const show = id => window.gotoPref(viewOf(id));
  for (const link of document.querySelectorAll("[data-go]")) link.addEventListener("click", () => show(link.dataset.go));

  const messages = {
    connecting: t("Connecting…", "Łączę…"),
    offline: t("Can’t reach Connect. We’ll retry automatically.", "Brak połączenia z Connect. Ponowimy próbę automatycznie."),
    unlock: t("Unlock Fleet to resume sync on this computer.", "Odblokuj Flotę, żeby wznowić synchronizację na tym komputerze."),
    locked: t("Couldn’t unlock Connect for this profile. Reopen the browser and try again.", "Nie udało się odblokować Connect dla tego profilu. Uruchom przeglądarkę ponownie."),
    denied: t("Access was removed. Disconnect before signing in again.", "Cofnięto dostęp. Odłącz komputer przed ponownym logowaniem."),
    full: t("The shared data is too large for this Connect server.", "Udostępniane dane przekraczają limit serwera Connect."),
    upgrade: t("Update Nostreka to sync this account. Your local changes are saved.", "Zaktualizuj Nostrekę, żeby synchronizować to konto. Lokalne zmiany są zapisane."),
    limited: t("Connect reached a limit. Your changes stay on this computer and sync will retry.", "Osiągnięto limit Connect. Zmiany pozostaną na tym komputerze do kolejnej próby synchronizacji."),
  };
  let step = "sign-in";
  let busy = false;
  function setBusy(value) {
    busy = value;
    for (const panel of panels) panel.inert = value;
  }
  let error = "";
  let pollError = "";
  let timer;
  let polling;
  let checkController;
  const signedIn = () => sync.connected && sync.status !== "denied";

  async function refresh() {
    try {
      if (sync.connected) {
        await sync.refresh();
      } else {
        checkController = new AbortController();
        const result = await sync.check(checkController.signal);
        if (checkController.signal.aborted) return;
        step = result.status;
      }
      pollError = "";
    } catch (e) {
      if (checkController?.signal.aborted) return;
      pollError = e.status === 410 ? t("This request expired. Cancel and start again.", "Prośba wygasła. Anuluj ją i zacznij ponownie.")
        : t("Couldn’t check Connect. Retrying…", "Nie udało się sprawdzić Connect. Ponawiam próbę…");
    } finally {
      checkController = null;
    }
  }

  async function poll() {
    if (!shown || document.hidden || controller.signal.aborted || busy || polling || (!sync.connected && !sync.signIn)) return;
    if (Services.io.offline) return;
    polling = refresh();
    await polling;
    polling = null;
    if (!controller.signal.aborted && !busy) {
      update();
      refreshLoad();
      if (shown && !document.hidden) timer = setTimeout(poll, 5000);
    }
  }

  // Changing who has access needs a recently typed passphrase. Ask for it here,
  // then finish the same choice.
  const confirming = get("confirmAccess");
  const confirmPhrase = get("confirmPhrase");
  let confirmation;
  function askPassphrase() {
    confirmPhrase.value = "";
    message("confirmStatus", "");
    confirmation = Promise.withResolvers();
    confirming.showModal();
    confirmPhrase.focus();
    return confirmation.promise;
  }
  confirming.addEventListener("close", () => {
    confirmPhrase.value = "";
    confirmation?.resolve(confirming.returnValue);
    confirming.returnValue = "";
  });
  get("cancelConfirm").addEventListener("click", () => confirming.close());
  get("confirmForm").addEventListener("submit", async event => {
    event.preventDefault();
    const passphrase = confirmPhrase.value;
    const confirm = get("confirm");
    if (!passphrase.trim() || confirm.disabled) return confirmPhrase.focus();
    confirmPhrase.value = "";
    confirm.disabled = true;
    message("confirmStatus", t("Checking…", "Sprawdzam…"));
    try {
      await sync.confirmFleet(passphrase);
      confirming.close("confirmed");
    } catch (e) {
      if (e.code === "fleet-changed") return confirming.close("changed");
      message("confirmStatus", e.status === 403 && e.code !== "unauthorized"
        ? t("Passphrase doesn’t match. Try again.", "Fraza nie pasuje. Spróbuj ponownie.")
        : t("Couldn’t check the passphrase. Check your connection and try again.",
          "Nie udało się sprawdzić frazy. Sprawdź połączenie i spróbuj ponownie."), true);
      confirmPhrase.focus();
    } finally {
      confirm.disabled = false;
    }
  });
  controller.signal.addEventListener("abort", () => confirming.close(), { once: true });

  async function confirmed(action) {
    try {
      return await action();
    } catch (e) {
      if (e.code !== "passphrase" || controller.signal.aborted) throw e;
      const answer = await askPassphrase();
      // Another computer changed what this choice was about. Show that before applying anything.
      if (answer === "changed") throw Object.assign(new Error(), { status: 409 });
      return answer === "confirmed" ? action() : false;
    }
  }

  async function run(action, progress = t("Saving…", "Zapisuję…"), failure) {
    if (busy) return;
    clearTimeout(timer);
    setBusy(true);
    error = pollError = "";
    message("status", progress);
    try {
      // Finish the in-flight roster read before applying the user’s choice.
      if (polling) await polling;
      if (!controller.signal.aborted) await confirmed(action);
    } catch (e) {
      error = (typeof failure === "function" ? failure(e) : failure) || {
        400: t("Check the address and try again.", "Sprawdź adres i spróbuj ponownie."),
        401: t("Sign in again to continue.", "Zaloguj się ponownie, żeby kontynuować."),
        403: t("Connect denied access. Check this computer’s permissions.", "Connect odmówił dostępu. Sprawdź uprawnienia tego komputera."),
        409: t("Access changed. Check the request and try again.", "Dostęp się zmienił. Sprawdź prośbę i spróbuj ponownie."),
        410: t("This request expired. Start again.", "Prośba wygasła. Zacznij ponownie."),
        413: messages.full,
        426: messages.upgrade,
        429: t("Too many attempts. Please wait before trying again.", "Zbyt wiele prób. Poczekaj i spróbuj ponownie."),
      }[e.status] || t("Couldn’t save the change. Check your connection and try again.", "Nie udało się zapisać zmiany. Sprawdź połączenie i spróbuj ponownie.");
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
        update();
        poll();
      }
    }
  }

  function openTab(kind) {
    if (controller.signal.aborted) return;
    Nostreka.openSettingsLink(win(), kind);
  }

  const origin = Services.prefs.getStringPref("nostreka.connect.origin", "").trim();
  get("name").value = Services.appinfo.OS === "Darwin" ? "Mac" : "Linux";
  message("defaultOrigin", origin);
  if (!origin) {
    get("custom").querySelector("summary").hidden = true;
    get("custom").open = true;
    get("defaultOrigin").hidden = true;
  } else get("custom").addEventListener("toggle", () => {
    get("defaultOrigin").hidden = get("custom").open;
    if (get("custom").open) get("server").focus();
  });
  get("next").addEventListener("click", () => {
    const server = get("custom").open ? get("server").value.trim() : origin;
    const name = get("name").value.trim();
    if (!name || !server) return message("status", t("Enter a computer name and server address.", "Wpisz nazwę komputera i adres serwera."), true);
    run(async () => {
      await sync.begin(server, name, controller.signal);
      if (sync.signIn) openTab("signIn");
    }, t("Starting sign-in…", "Rozpoczynam logowanie…"));
  });
  get("openSignIn").addEventListener("click", () => {
    if (step === "sign-in" && sync.signIn) openTab("signIn");
  });
  get("cancelJoin").addEventListener("click", () => {
    checkController?.abort();
    run(() => sync.cancel());
  });
  get("start").addEventListener("click", () => run(() => {
    if (step === "first" && sync.signIn && !pollError) return sync.start(false);
  }));

  function renderEnrollment() {
    const joining = sync.signIn;
    get("setup").hidden = !!joining || sync.connected;
    get("joining").hidden = !joining;
    get("pending").hidden = step !== "pending" || !!sync.fleet;
    get("linked").hidden = !sync.fleet && !sync.localUnlocked && !sync.canSetupFleet && !(sync.connected && sync.canDisconnect);
    get("lock").hidden = !sync.fleet && !sync.localUnlocked;
    get("disconnect").hidden = !sync.connected;
    if (get("linked").hidden) get("account").open = false;
    get("next").disabled = sync.status === "locked";
    if (!joining) step = "sign-in";
    get("signIn").hidden = get("openSignIn").hidden = step !== "sign-in";
    get("first").hidden = get("start").hidden = step !== "first";
    message("address", sync.origin ? new URL(sync.origin).host : "Connect");
    message("sidebarHint", sync.fleet && sync.pendingSidebar && !sync.protectedSidebar
      ? t("Access granted. Open Sync to merge tabs.", "Masz dostęp. Karty scalisz w sekcji Ten komputer i Sync.") : "");
    const owner = sync.fleet?.owner || (sync.canSetupFleet && sync.identity.id);
    get("identity").hidden = !owner;
    message("ownPhrase", owner ? phrase(owner) : "");
    message("ownId", get("identity").hidden ? "" : owner);
    get("disconnect").disabled = !sync.canDisconnect;
    const pending = sync.fleet && sync.pendingRevocations + sync.services.filter(r => r.pending).length;
    message("revocations", pending ? t(`Pending revocations (${pending}). Keep the issuing hosts online until cleanup finishes.`,
      `Trwa cofanie dostępu (${pending}). Pozostaw hosty, które go przyznały, online do zakończenia operacji.`) : "");
  }

  get("disconnect").addEventListener("click", () => {
    if (window.confirm(t("Disconnect this computer and remove the operators it approved? Downloaded data stays here.", "Odłączyć ten komputer i usunąć zatwierdzonych przez niego operatorów? Pobrane dane pozostaną tutaj."))) {
      run(() => sync.disconnect());
    }
  });

  function fleetHost(id) {
    return pairFleet?.hosts.find(h => h.id === id);
  }

  function privateName({ id, name }) {
    return pairFleet.devices[id]?.name ?? (name && name !== id.slice(0, 12) ? name : fleetHost(id)?.name);
  }

  function deviceName(id, compact = false) {
    const name = pairFleet && privateName(sync.devices.find(d => d.id === id) ?? { id });
    if (!name) return id;
    return compact ? name : `${name} · ${id}`;
  }

  function clearPassphrase() {
    get("passphrase").value = get("repeatPhrase").value = "";
  }

  // The new computer advertises sync only after pairing and connecting its tools to Tet.
  // Never infer support from the advertised services at the start of pairing.
  let guidanceKey;
  const syncNotes = new Map();
  function renderSyncNotes(synced) {
    for (const [environmentId, note] of syncNotes) {
      const { at, refused } = synced.find(row => row.environmentId === environmentId) ?? {};
      const last = at && t("Last synced: ", "Ostatnia synchronizacja: ") +
        new Date(at).toLocaleString(t("en", "pl"), { dateStyle: "short", timeStyle: "short" });
      const kept = refused && t("This computer has newer rules than Tet and keeps them. To take Tet’s rules, stop syncing and start it again.",
        "Ten komputer ma nowsze zasady niż Tet i przy nich zostaje. Żeby przyjął zasady Teta, zatrzymaj synchronizację i włącz ją ponownie.");
      note.className = refused ? "warning" : "";
      note.textContent = [last, kept].filter(Boolean).join(" · ");
    }
  }
  function renderGuidance(fleet) {
    const panel = get("guidanceSync");
    const { guidanceSync: { synced = [], ...options } = {}, homeEnvironmentId } = Hosts.catalog ?? {};
    renderSyncNotes(synced);
    const source = fleet?.hosts.find(h => h.id === options?.host && h.services.includes("tet"));
    const key = JSON.stringify([fleet?.hosts, options, homeEnvironmentId, fleet?.recipient, get("syncPanel").hidden]);
    if (guidanceKey === key) return;
    guidanceKey = key;
    syncNotes.clear();
    panel.replaceChildren();
    panel.hidden = true;
    message("guidanceHint", !fleet ? t("Connect and unlock Fleet to sync with other hosts.",
      "Połącz się i odblokuj Flotę, żeby synchronizować z innymi hostami.") :
      t("Pair a supported host in Fleet and let Tet run agents there.",
        "Dodaj obsługiwany host we Flocie i zezwól Tetowi na uruchamianie tam agentów."));
    if (!source || !homeEnvironmentId || get("syncPanel").hidden) return;
    const { syncHosts, syncGrants } = options;
    for (const grant of syncGrants) {
      const computer = fleetHost(grant.device);
      if (!computer) continue;
      const row = element("div");
      row.className = "row";
      const stop = button(t("Stop syncing", "Zatrzymaj synchronizację"), () => {
        if (!window.confirm(t("Stop syncing? Cached rules and skills will be cleared on reconnect.",
          "Zatrzymać synchronizację? Lokalna kopia zasad i umiejętności zostanie usunięta po połączeniu."))) return;
        run(() => {
          if (sync.fleet !== fleet || !stop.isConnected ||
              !Hosts.catalog?.guidanceSync?.syncGrants.some(g => g.id === grant.id && g.device === grant.device)) return;
          return sync.revokeGuidance(fleet, { id: grant.id, device: grant.device, host: source.id });
        });
      });
      const name = element("div");
      const note = element("p");
      name.append(element("strong", source.name + " → " + computer.name), note);
      syncNotes.set(grant.environmentId, note);
      row.append(name, stop);
      panel.hidden = false;
      panel.append(row);
    }
    for (const { device, environmentId } of syncHosts) {
      const computer = fleet.hosts.find(h => h.id === device && h.services.includes("tools"));
      if (!computer || syncGrants.some(g => g.device === device && g.environmentId === environmentId)) continue;
      const cache = element("input");
      cache.type = "checkbox";
      const label = element("label");
      label.className = "choice";
      label.append(cache, t("Keep a dated offline copy of Rules and Skills only",
        "Zachowaj datowaną kopię offline tylko Zasad i Umiejętności"));
      const start = button(t("Start syncing", "Włącz synchronizację"), () => {
        const keep = cache.checked;
        const question = keep ? t("Sync and keep a dated offline copy of Rules and Skills only?",
          "Synchronizować i zachować datowaną kopię offline tylko Zasad i Umiejętności?") :
          t("Sync while Tet is online?", "Synchronizować, gdy Tet jest dostępny?");
        if (!window.confirm([serviceNames.guidance, source.name + " → " + computer.name, question].join("\n"))) return;
        run(async () => {
          const current = sync.fleet;
          const latest = Hosts.catalog?.guidanceSync;
          if (!start.isConnected || !current || current.recipient !== fleet.recipient ||
              Hosts.catalog?.homeEnvironmentId !== homeEnvironmentId || latest?.host !== source.id ||
              !current.hosts.some(h => h.id === source.id && h.name === source.name && h.services.includes("tet")) ||
              !current.hosts.some(h => h.id === device && h.name === computer.name && h.services.includes("tools")) ||
              !latest.syncHosts.some(h => h.device === device && h.environmentId === environmentId) ||
              latest.syncGrants.some(g => g.device === device && g.environmentId === environmentId)) return;
          await sync.syncGuidance({ fleet: current, host: source.id, recipient: device,
            guidance: { access: "sync", spaceId: "personal", homeEnvironmentId, environmentId, cache: keep } });
          start.disabled = true;
        });
      });
      const row = element("details");
      const pref = "nostreka.guidance.offered." + source.id + "." + device;
      if (!Services.prefs.getBoolPref(pref, false)) {
        row.open = true;
        Services.prefs.setBoolPref(pref, true);
      }
      row.append(element("summary", serviceNames.guidance + " · " + computer.name), label, start);
      panel.hidden = false;
      panel.append(row);
    }
    renderSyncNotes(synced);
    if (!panel.hidden) message("guidanceHint", t("Without an offline copy, rules and skills are available while Tet is online.",
      "Bez kopii offline zasady i umiejętności są dostępne, gdy Tet jest online."));
  }

  let fleetKey;
  const pins = [];
  function renderFleet() {
    const pending = step === "pending" && !!sync.signIn;
    const id = pending ? sync.signIn.id : signedIn() ? sync.identity.id : null;
    const fleet = id && sync.fleet?.recipient === id ? sync.fleet : null;
    renderPairing(fleet);
    renderGuidance(!pending && shown === "guidance" ? fleet : null);
    const setup = !!id && !pending && !fleet && sync.needsFleetSetup;
    const operators = setup ? sync.devices.filter(d => d.operator && !d.blocked && d.approvedBy === id && d.services?.length)
      .map(({ id, services }) => ({ id, services })) : [];
    // Polling must preserve edits, but never carry consent to a changed recipient or offer.
    const key = JSON.stringify([id, pending, setup, operators, fleet]);
    if (key !== fleetKey) {
      fleetKey = key;
      clearPassphrase();
      renderServers();
      get("lockTitle").hidden = get("blockHint").hidden = setup;
      get("setupHost").hidden = !!operators.length || Hosts.managed;
      get("fleetSetup").hidden = get("repeat").hidden = !setup;
      get("fleetLocked").hidden = !id || !!fleet || (setup && !operators.length);
      get("addComputer").hidden = !fleet || pending;
      message("unlock", setup ? t("Set up Fleet", "Skonfiguruj Flotę") : t("Unlock Fleet", "Odblokuj Flotę"));
      get("fleetHosts").replaceChildren();
      pins.length = 0;
      for (const { id, services } of operators) {
        const check = element("input");
        const name = element("input");
        check.type = name.type = "text";
        check.autocomplete = name.autocomplete = "off";
        check.spellcheck = false;
        name.maxLength = 60;
        const label = element("label", t(`Full host ID · ${id.slice(0, 12)}…`,
            `Pełny identyfikator hosta · ${id.slice(0, 12)}…`));
        label.append(check);
        const title = element("label", t("Private host name", "Prywatna nazwa hosta"));
        title.append(name);
        get("fleetHosts").append(label, element("p", services.map(s => serviceNames[s]).join(" · ")), title);
        pins.push({ id, services, check, name });
      }
    }
    get("unlock").disabled = !id || (!!pollError && !sync.canUnlockLocal) || (setup && !pins.length);
  }

  get("unlock").addEventListener("click", () => {
    const setup = !get("fleetSetup").hidden;
    const passphrase = get("passphrase").value;
    const repeat = get("repeatPhrase").value;
    clearPassphrase();
    if (!passphrase.trim()) return get("passphrase").focus();
    const remember = get("rememberFleet").checked;
    const hosts = [];
    if (setup) {
      if (passphrase.trim().length < 15 || passphrase !== repeat) {
        return message("status", t("Use matching passphrases of at least 15 characters.", "Wpisz dwukrotnie tę samą frazę o długości co najmniej 15 znaków."), true);
      }
      for (const { id, services, check, name } of pins) {
        if (!check.value && !name.value.trim()) continue;
        if (check.value.trim() !== id || !name.value.trim()) {
          return message("status", t("Check the full host ID and enter a private name.", "Sprawdź pełny identyfikator hosta i wpisz prywatną nazwę."), true);
        }
        hosts.push({ id, name: name.value.trim(), services });
      }
      if (!hosts.length) return message("status", t("Verify at least one host first.", "Najpierw zweryfikuj co najmniej jeden host."), true);
    }
    const key = fleetKey;
    run(async () => {
      renderFleet();
      if (key !== fleetKey || get("unlock").disabled || sync.fleet) return;
      await (setup ? sync.setupFleet(passphrase, hosts, remember) : sync.unlockFleet(passphrase, remember));
      if (remember && sync.moving) error = t("Fleet is open, but this computer isn’t fully set up yet. If you restart it now, we’ll ask for the passphrase again.",
        "Flota jest otwarta, ale konfiguracja tego komputera jeszcze trwa. Jeśli teraz uruchomisz przeglądarkę ponownie, zapytamy o frazę jeszcze raz.");
    }, setup ? t("Setting up Fleet…", "Konfiguruję Flotę…") : t("Unlocking Fleet…", "Odblokowuję Flotę…"), e => {
      if (e.code === "no-fleet-host") return t("No computer to connect yet", "Nie ma jeszcze komputera do połączenia");
      if (e.code === "stale-fleet") return t("Connect returned older Fleet settings than this browser last used. Your access hasn’t changed. Try again later.",
        "Connect zwrócił starsze ustawienia Floty niż ostatnio używane w tej przeglądarce. Dostęp się nie zmienił. Spróbuj ponownie później.");
      return setup ? t("Couldn’t set up Fleet. Check your hosts and connection.", "Nie udało się skonfigurować Floty. Sprawdź hosty i połączenie.")
        : t("Couldn’t unlock Fleet. Check your passphrase and connection.", "Nie udało się odblokować Floty. Sprawdź frazę i połączenie.");
    });
  });
  get("lock").addEventListener("click", () => {
    const locking = sync.lockFleet();
    update();
    run(() => locking, t("Locking Fleet…", "Blokuję Flotę…"),
      t("Couldn’t save the lock. Fleet may unlock again after a restart.",
        "Nie udało się zapisać blokady. Po ponownym uruchomieniu Flota może się odblokować."));
  });

  // Resume only the broker’s local request. Never reuse pasted IDs or choices after locking.
  const pairPanel = get("computerPair");
  let pairFleet, pairId;
  function renderPairing(fleet) {
    const id = fleet && sync.localPair?.id;
    if (pairFleet === fleet && pairId === id) return;
    const sameRoster = fleet && pairFleet?.recipient === fleet.recipient && pairFleet.owner === fleet.owner && pairPanel.hidden;
    pairFleet = fleet;
    pairId = id;
    get("account").open = false;
    get("ownerFields").replaceChildren();
    if (fleet) ownerFields(get("ownerFields"));
    if (id) waitForLocal();
    else if (!sameRoster) pairPage();
  }

  function pairPage(title, hint) {
    if (!busy && error) {
      error = "";
      message("status", pollError, !!pollError);
    }
    pairPanel.replaceChildren();
    pairPanel.hidden = !title;
    get("roster").hidden = !!title;
    if (shown === "fleet") document.querySelector(".main-content").scrollTo(0, 0);
    if (!title) return;
    const heading = element("h2", title);
    heading.tabIndex = -1;
    const back = button(t("← Back", "← Wróć"), () => pairId ? cancelHere() : pairPage());
    back.className = "plain";
    pairPanel.append(back, heading, element("p", hint));
    // The panel is inert until the pending request finishes.
    requestAnimationFrame(() => {
      if (heading.isConnected) (pairPanel.querySelector('input[type="text"]') || heading).focus();
    });
  }

  function pairActions(label, action, back = () => pairPage()) {
    const row = element("div");
    row.className = "row";
    if (back) row.append(button(t("Cancel", "Anuluj"), back));
    const next = button(label, action);
    next.className = "primary";
    row.append(next);
    pairPanel.append(row);
    return next;
  }

  function copyButton(code, label) {
    const owner = pairFleet.owner;
    const copy = button(label, () => {
      if (sync.fleet !== pairFleet || owner !== sync.fleet?.owner) return;
      try {
        Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper).copyString(code.textContent);
        copy.textContent = t("Copied", "Skopiowano");
      } catch {
        message("status", t("Select the text and copy it manually.", "Zaznacz tekst i skopiuj go ręcznie."), true);
      }
    });
    return copy;
  }

  function ownerFields(parent) {
    const code = element("code", pairFleet.owner);
    code.dir = "ltr";
    parent.append(code, copyButton(code, t("Copy Owner ID", "Kopiuj Owner ID")));
  }

  function pairingFailure(e) {
    if (e.status === 401 || e.status === 410) {
      return t("Pairing expired. Cancel and start again.", "Parowanie wygasło. Anuluj je i zacznij ponownie.");
    }
    if (e.status === 409) {
      return t("The host list changed. Lock Fleet and unlock it again.",
        "Lista hostów się zmieniła. Zablokuj Flotę i odblokuj ją ponownie.");
    }
    if (e.status === 403) {
      return t("Access denied or host key changed. Verify the host before trying again.",
        "Brak dostępu lub inny klucz. Sprawdź tożsamość hosta przed kolejną próbą.");
    }
    return t("Couldn’t pair. Check the connection and whether the host is already linked.",
      "Nie udało się połączyć. Sprawdź połączenie i czy komputer nie jest już dodany.");
  }

  get("addComputer").addEventListener("click", () => {
    pairPage(t("Add computer", "Dodaj komputer"), t("What would you like to connect?", "Co chcesz połączyć?"));
    function destination(title, hint, action) {
      const item = button(title, action);
      item.className = "destination";
      item.append(element("span", hint));
      pairPanel.append(item);
    }
    if (!Hosts.managed) {
      destination(t("This computer", "Ten komputer"), t("Use the local Nostreka AI service.",
        "Połącz działającą tu usługę Nostreka AI."), pairHere);
    }
    destination(t("Another computer", "Inny komputer"), t("Use Nostreka there or pair through a terminal.",
      "Użyj zainstalowanej tam Nostreki albo połącz przez terminal."), pairElsewhere);
    destination(serviceNames.browser, t("Keep tabs open for you and your agents on a Linux x86-64 computer.",
      "Wspólne karty dla Ciebie i agentów pozostaną otwarte na komputerze z Linuksem x86-64."), () => terminal(true));
    pairPanel.append(button(t("Cancel", "Anuluj"), () => pairPage()));
  });

  function pairHere() {
    if (!Hosts.localAvailable || !Hosts.host.enabled || !Hosts.host.ready) {
      pairPage(t("Start Nostreka AI", "Uruchom Nostreka AI"),
        t("Check local AI in This computer & Sync, then return to Fleet.",
          "Sprawdź lokalne AI w sekcji Ten komputer i Sync, potem wróć do Floty."));
      pairPanel.append(button(t("This computer & Sync", "Ten komputer i Sync"), () => show("computer")));
      const check = pairActions(t("Check again", "Sprawdź ponownie"), () => run(async () => {
        await refreshLocal();
        if (check.isConnected) pairHere();
      }, t("Checking…", "Sprawdzam…"), pairingFailure));
      return;
    }
    pairPage(t("Add this computer", "Dodaj ten komputer"),
      t("Sign in to the same account in the new tab. Then return to Fleet. Nostreka exchanges the IDs locally.",
        "Zaloguj się na to samo konto w nowej karcie. Potem wróć do Floty. Nostreka wymieni identyfikatory lokalnie."));
    const hostOnly = element("input");
    hostOnly.type = "checkbox";
    const label = element("label");
    label.className = "choice";
    label.append(hostOnly, t("Offer tools instead of hosting Tet here",
      "Ten komputer ma oferować narzędzia zamiast pełnić rolę domu Teta"));
    pairPanel.append(label);
    pairActions(t("Sign in", "Zaloguj się"), () => {
      const fleet = pairFleet;
      run(async () => {
        if (!fleet || sync.fleet !== fleet || sync.localPair) return;
        await sync.startLocalPair("Nostreka AI", hostOnly.checked);
        if (sync.fleet === fleet && sync.localPair) openTab("localPair");
      }, t("Starting pairing…", "Rozpoczynam parowanie…"), pairingFailure);
    });
  }

  function cancelHere() {
    const id = pairId;
    run(() => {
      if (id && sync.localPair?.id === id) return sync.cancelLocalPair();
    }, t("Cancelling pairing…", "Anuluję parowanie…"), pairingFailure);
  }

  function waitForLocal() {
    pairPage(t("Finish signing in", "Dokończ logowanie"),
      t("After signing in for the local service, check this computer.",
        "Po zalogowaniu usługi Nostreka AI sprawdź ten komputer."));
    pairPanel.append(button(t("Reopen sign-in", "Otwórz ponownie logowanie"), () => {
      if (pairId && sync.localPair?.id === pairId) openTab("localPair");
    }));
    pairActions(t("Check this computer", "Sprawdź komputer"), () => inspect(pairId, true), cancelHere);
  }

  function pairElsewhere() {
    pairPage(t("Open Fleet on the other computer", "Otwórz Flotę na drugim komputerze"),
      t("In Nostreka, sign in to the same account, unlock Fleet and choose Add computer → This computer.",
        "Jeśli masz tam Nostrekę, zaloguj się na to samo konto, odblokuj Flotę i wybierz Dodaj komputer → Ten komputer."));
    pairActions(t("Pair through a terminal", "Połącz przez terminal"), () => terminal());
  }

  function terminal(browser = false) {
    pairPage(browser ? t("1 of 3 · Pair a remote browser", "1 z 3 · Połącz zdalną przeglądarkę")
      : t("1 of 3 · Get the Host ID", "1 z 3 · Skopiuj Host ID"),
      t("Run this on the host computer and sign in. Paste the full Host ID from its terminal here.",
        "Na wybranym komputerze uruchom polecenie i zaloguj się. Wklej tutaj pełny Host ID z terminala."));
    const origin = "'" + sync.origin.replaceAll("'", "'\\''") + "'";
    const role = browser ? " --role browser" : "";
    const command = element("code", `curl -fsSL https://nostreka.com/install-ai.sh | sh -s -- setup${role} --origin ${origin}`);
    command.dir = "ltr";
    const id = element("input");
    id.type = "text";
    id.dir = "ltr";
    id.autocomplete = "off";
    id.spellcheck = false;
    const label = element("label", "Host ID");
    label.append(id);
    const modes = element("details");
    modes.append(element("summary", t("Options and existing installations", "Opcje i istniejące instalacje")),
      element("p", browser
        ? t("Append --always-on to keep the browser running after logout.",
          "Dopisz --always-on, jeśli przeglądarka ma działać po wylogowaniu z Linuksa.")
        : t("Append --role agent for a host only or --role tet for a dedicated Tet home.",
          "Dopisz --role agent, jeśli komputer ma być tylko hostem, albo --role tet, jeśli ma być osobnym domem Teta.")),
      element("p", browser ? t("Pair an installed remote browser", "Połącz zainstalowaną zdalną przeglądarkę")
        : t("Pair an existing Nostreka AI installation", "Parowanie zainstalowanej wersji Nostreka AI")),
      element("code", (browser ? "nostreka-ai-browser pair" : "nostreka-ai connect pair") + " --origin " + origin));
    pairPanel.append(command, copyButton(command, t("Copy command", "Kopiuj polecenie")), modes, label);
    const check = pairActions(t("Check computer", "Sprawdź komputer"), () => inspect(id.value.trim(), false));
    check.disabled = true;
    id.addEventListener("input", () => { check.disabled = !id.value.trim(); });
  }

  function inspect(id, local) {
    if (!local && !/^[\w-]{43}$/.test(id)) {
      error = t("Paste the full 43-character Host ID from the terminal.",
        "Wklej cały Host ID z terminala. Powinien mieć 43 znaki.");
      return message("status", error, true);
    }
    if (fleetHost(id)) {
      error = t("This computer is already in Fleet.", "Ten komputer jest już we Flocie.");
      return message("status", error, true);
    }
    const fleet = pairFleet;
    run(async () => {
      if (!fleet || sync.fleet !== fleet) return;
      const host = await sync.inspectFleetHost(id);
      if (controller.signal.aborted || sync.fleet !== fleet) return;
      if (!host || host.id !== id || host.local !== local) {
        error = local ? t("Finish signing in for Nostreka AI and check again.",
          "Dokończ logowanie usługi Nostreka AI i sprawdź ponownie.")
          : t("No matching request. Check the full Host ID and sign-in on the other computer.",
            "Brak pasującego zgłoszenia. Sprawdź pełny Host ID i logowanie na drugim komputerze.");
        return;
      }
      reviewHost(host, fleet);
    }, t("Checking computer…", "Sprawdzam komputer…"), pairingFailure);
  }

  function reviewHost({ id, services, local }, fleet) {
    pairPage(local ? t("Add this computer", "Dodaj ten komputer") : t("2 of 3 · Check computer", "2 z 3 · Sprawdź komputer"),
      t("Available services", "Dostępne usługi") + " · " + services.map(s => serviceNames[s]).join(" · "));
    const name = element("input");
    name.type = "text";
    name.autocomplete = "off";
    name.maxLength = 60;
    const label = element("label", t("Private name", "Prywatna nazwa"));
    label.append(name);
    const code = element("code", id);
    code.dir = "ltr";
    code.setAttribute("aria-label", "Host ID");
    pairPanel.append(code, label, element("p", t("Your other computers get access right away. On the web and phone, sign in again.",
      "Twoje pozostałe komputery od razu dostaną dostęp. W przeglądarce internetowej i na telefonie zaloguj się ponownie.")));
    const browserHosts = new Map();
    if (services.includes("browser")) {
      pairPanel.append(element("p", t("Your installed Nostreka clients can view and control remote tabs. Choose which personal agent hosts can use them.",
        "W zainstalowanej Nostrece możesz oglądać i przejmować zdalne karty. Wybierz, z których komputerów agenci mogą ich używać.")));
      if (!fleet.hosts.some(h => h.services.includes("browser"))) {
        for (const host of fleet.hosts.filter(h => h.services.includes("host") && !fleet.devices[h.id]?.household)) {
          browserHosts.set(host.id, roleSwitch(pairPanel, fleet.devices[host.id]?.browserAccess !== false, host.name));
        }
      }
    } else pairPanel.append(element("p", storageAccess));
    const browser = services.includes("host") && fleet.hosts.some(h => h.services.includes("browser"))
      ? roleSwitch(pairPanel, true, browserHere) : null;
    const agents = services.includes("tools") ? roleSwitch(pairPanel, true, agentsHere) : null;
    const add = pairActions(t("Add computer", "Dodaj komputer"), () => {
      const privateName = name.value.trim();
      run(async () => {
        if (!privateName || sync.fleet !== fleet || (local && sync.localPair?.id !== id)) return;
        await sync.addFleetHost({ id, name: privateName, services, agents: !!agents?.checked,
          browser: browser?.checked ?? true, exclude: [...browserHosts].filter(([, toggle]) => !toggle.checked).map(([id]) => id) });
        if (controller.signal.aborted) return;
        renderFleet();
        if (pairFleet?.owner !== fleet.owner || pairFleet.recipient !== fleet.recipient || !fleetHost(id)) return;
        pairPage(local ? t("Computer added", "Dodano komputer") :
          t("3 of 3 · Confirm on the other computer", "3 z 3 · Potwierdź na drugim komputerze"),
          local ? t("Your other computers can now connect to it.", "Pozostałe komputery mogą się już z nim łączyć.")
            : t("Paste the full Owner ID into the terminal and confirm there. Keep your passphrase here.",
              "Wklej cały Owner ID do terminala i tam potwierdź połączenie. Nie wpisuj tam swojej frazy."));
        pairPanel.querySelector("h2").append(" · ", element("bdi", privateName));
        if (!local) ownerFields(pairPanel);
        if (services.includes("tools")) pairPanel.append(element("p",
          t("After connecting tools to Tet, you can sync Rules, Skills and Tasks with Tet home on supported computers.",
            "Po połączeniu narzędzi z Tetem możesz synchronizować Zasady, Umiejętności i Zadania z domem Teta na obsługiwanych komputerach.")));
        pairActions(t("Back to Fleet", "Wróć do Floty"), () => pairPage(), null);
      }, t("Adding computer…", "Dodaję komputer…"), pairingFailure);
    }, local ? cancelHere : undefined);
    add.disabled = true;
    name.addEventListener("input", () => { add.disabled = !name.value.trim(); });
  }

  let request;
  let requestsKey;
  function renderRequests() {
    const pending = signedIn() && sync.canSetupFleet ? sync.pending.filter(d => d.operator && !d.blocked && !d.web) : [];
    const select = get("request");
    const next = pending.find(item => item.id === select.value) || pending[0];
    const key = JSON.stringify(pending.map(d => d.id));
    if (key !== requestsKey) {
      requestsKey = key;
      select.replaceChildren(...pending.map(d => option(d.id.slice(0, 12) + "…", d.id)));
      if (next) select.value = next.id;
    }
    get("add").hidden = !next;
    if (request?.id !== next?.id || request?.phrase !== next?.phrase) {
      request = next;
      get("operatorId").value = "";
      get("matches").checked = false;
      message("matchPhrase", next?.phrase || "");
    }
    if (!next) return;
    const local = sync.localPair?.id === next.id ? sync.localPair : null;
    message("localMatch", local ? t("Local pairing phrase · ", "Lokalna fraza parowania · ") + local.phrase : "");
    get("approve").disabled = !!pollError || !next.phrase || !get("matches").checked ||
      get("operatorId").value.trim() !== next.id || (!!local && local.phrase !== next.phrase);
  }
  get("add").addEventListener("change", renderRequests);
  get("operatorId").addEventListener("input", renderRequests);
  get("approve").addEventListener("click", () => {
    const selected = request;
    run(() => {
      renderRequests();
      if (!selected || selected !== request || get("approve").disabled) return;
      return sync.approve(selected.id, { trustOperator: true, phrase: selected.phrase });
    }, t("Trusting operator…", "Zatwierdzam operatora…"), t("Couldn’t trust the operator. Check the request and host connection.", "Nie udało się zatwierdzić operatora. Sprawdź prośbę i połączenie z hostem."));
  });

  const storageAccess = t("Hosts running Tet, conversations or tools can read and write Space files on all storage hosts.",
    "Hosty obsługujące Teta, rozmowy lub narzędzia mogą czytać i zapisywać pliki Spaces na wszystkich hostach z magazynem plików.");

  const browserHere = t("Agents can use the remote browser", "Agenci mogą korzystać ze zdalnej przeglądarki");
  const agentsHere = t("Tet may run agents here", "Tet może tu uruchamiać agentów");
  const sharedLabel = t("Shared with household", "Wspólny dla domowników");
  const tetHome = t("Tet home", "Dom Teta");
  const thisComputer = t("This computer", "Ten komputer");
  const browserLabel = t("Nostreka browser", "Przeglądarka Nostreka");
  const technical = t("Technical details", "Szczegóły techniczne");
  const revokeLabel = t("Revoke", "Cofnij");

  function line(...children) {
    const row = element("div");
    row.className = "row";
    row.append(...children);
    return row;
  }

  function info(title, caption) {
    const box = element("div");
    box.className = "grow";
    box.append(element("strong", title));
    if (caption) box.append(element("small", caption));
    return box;
  }

  function disclosure(key, ...items) {
    const details = element("details");
    details.dataset.key = key;
    const summary = element("summary");
    summary.dataset.focus = "summary:" + key;
    summary.append(...items);
    details.append(summary);
    return details;
  }

  function roleSwitch(panel, checked, text) {
    const label = element("label");
    label.className = "choice role-switch";
    const toggle = element("input");
    toggle.type = "checkbox";
    toggle.setAttribute("role", "switch");
    toggle.checked = checked;
    label.append(element("span", text), toggle);
    panel.append(label);
    return toggle;
  }

  function saveRoles(fleet, selection) {
    run(() => sync.saveFleetRoles(fleet, selection), undefined, e => e.status === 409
      ? t("Roles changed on another computer. Check them and try again.", "Role zmieniły się na innym komputerze. Sprawdź je i spróbuj ponownie.") : "");
  }

  let reviewedFleet, reviewedHosts;
  function renderRoleReview() {
    const ids = pairFleet?.hosts.map(h => h.id).join();
    if (reviewedFleet === pairFleet && reviewedHosts === ids) return;
    const fleet = reviewedFleet = pairFleet;
    reviewedHosts = ids;
    const panel = get("hostRoles");
    panel.replaceChildren();
    const proposal = fleet?.roles?.proposal;
    panel.hidden = !fleet?.roles?.error && !proposal;
    if (fleet?.roles?.error) {
      panel.append(element("p", t("Couldn’t apply host access. Lock Fleet and unlock it again.",
        "Nie udało się zastosować uprawnień hostów. Zablokuj Flotę i odblokuj ją ponownie.")));
    }
    if (!proposal || !fleet.hosts.some(h => !h.roles)) return;
    panel.append(element("h2", t("Confirm computer roles", "Potwierdź role komputerów")),
      element("p", t("These suggestions reflect your current connections. Fleet will apply your choices each time you unlock it.",
        "Propozycje wynikają z obecnych połączeń. Flota zastosuje Twój wybór przy każdym odblokowaniu.")));
    const reviewed = fleet.hosts.map(h => h.id);
    const homes = fleet.unlistedHosts.some(h => h.roles?.home) ? [] : fleet.hosts.filter(h => h.services.includes("tet"));
    const home = element("select");
    const choices = new Map();
    const confirm = button(t("Confirm roles", "Potwierdź role"), () => {
      const agents = [...choices].filter(([, toggle]) => toggle.checked).map(([id]) => id);
      saveRoles(fleet, { home: home.value || null, agents, reviewed });
    });
    confirm.className = "primary";
    if (homes.length) {
      home.ariaLabel = tetHome;
      if (!homes.some(h => h.id === proposal.home)) home.append(option(t("Choose a Tet home…", "Wybierz dom Teta…"), ""));
      for (const host of homes) home.append(option(host.name, host.id));
      home.value = proposal.home || "";
      confirm.disabled = !home.value;
      home.addEventListener("change", () => { confirm.disabled = !home.value; });
      panel.append(line(tetHome, home));
    }
    const workers = fleet.hosts.filter(h => h.services.includes("tools"));
    if (workers.length) {
      const section = element("section");
      section.append(element("strong", t("Where may Tet run agents?", "Gdzie Tet może uruchamiać agentów?")),
        element("p", t("You can still start agents yourself on any of these computers.",
          "Na każdym z tych komputerów nadal możesz samodzielnie uruchamiać agentów.")));
      for (const host of workers) {
        const computer = fleet.devices[host.id]?.computer ?? host.id;
        const label = host.name + (fleet.devices[computer]?.household ? " · " + sharedLabel : "");
        choices.set(host.id, roleSwitch(section, proposal.agents.includes(host.id), label));
      }
      panel.append(section);
    }
    const stores = fleet.hosts.filter(h => h.services.includes("storage")).map(h => h.name);
    if (stores.length) {
      const storage = new Intl.ListFormat(locale).format(stores);
      const section = element("section");
      section.append(element("strong", serviceNames.storage + " · " + storage),
        element("p", t(`Computers running Tet, conversations or tools can read and write Space files on ${storage}.`,
          `Komputery obsługujące Teta, rozmowy lub narzędzia mogą odczytywać i zapisywać pliki Spaces na ${storage}.`)));
      panel.append(section);
    }
    panel.append(confirm);
  }

  function browserSync(device, body) {
    if (!sync.canApprove || !device.sidebar || device.here || device.operator || device.blocked || sync.protectedSidebar) return;
    const target = privateName(device) || browserLabel;
    const panel = disclosure("sync-" + device.id, t("Browser sync", "Synchronizacja przeglądarki"));
    for (const [name, title] of Object.entries(collections)) {
      const { granted, canGrant } = sync.access(name, device.id);
      if (!canGrant || (granted && device.manager) || offline()) {
        if (granted) panel.append(line(title, element("small", t("Granted", "Dostęp nadany"))));
        continue;
      }
      const label = granted ? revokeLabel : t("Allow", "Zezwól");
      const control = button(label, () => {
        const fleet = sync.fleet;
        const question = granted
          ? t("Revoke access? Downloaded data stays on the device.", "Cofnąć dostęp? Pobrane dane zostaną na urządzeniu.")
          : t("Allow this browser to sync this data?", "Zezwolić tej przeglądarce na synchronizację tych danych?");
        if (!window.confirm(`${title} · ${target}\n${question}`)) return;
        run(() => {
          const access = sync.access(name, device.id);
          if (!fleet || sync.fleet !== fleet || !signedIn() || offline() || !access.canGrant || access.granted !== granted ||
              !sync.devices.some(d => d.id === device.id && d.sidebar && !d.blocked && !d.operator && !d.here)) return;
          return sync.setCollection(name, device.id, !granted);
        });
      });
      control.ariaLabel = `${label} · ${title} · ${target}`;
      control.dataset.focus = `sync:${device.id}:${name}`;
      panel.append(line(title, control));
    }
    if (panel.childElementCount > 1) body.append(panel);
  }

  function setAgents(fleet, worker, enabled) {
    if (enabled || window.confirm(t(`Stop Tet from running agents on ${worker.name}? You can still start agents yourself.`,
      `Zabronić Tetowi uruchamiania agentów na komputerze ${worker.name}? Nadal możesz samodzielnie uruchamiać agentów.`))) {
      saveRoles(fleet, { host: worker.id, enabled });
    }
  }

  function accessRows(body, details, group, routes, names) {
    const fleet = pairFleet;
    const hosts = group.map(d => fleetHost(d.id)).filter(Boolean);
    const has = id => group.some(d => d.id === id);
    if (fleet.hosts.some(h => h.services.includes("browser"))) {
      for (const device of group) {
        const pin = fleetHost(device.id), meta = fleet.devices[device.id];
        if (device.blocked || (meta?.household && !pin?.services.includes("host"))) continue;
        if (pin?.services.includes("browser")) {
          if (pin.placement === "open") body.append(line(t("Default for new tabs", "Domyślna dla nowych kart")));
          else body.append(line(button(t("Use for new tabs", "Używaj dla nowych kart"),
            () => saveRoles(fleet, { browser: { primary: device.id } }))));
        } else if (pin?.services.includes("host") || meta?.native) {
          const label = meta?.household ? t("Allow agents of the Seszat owner only", "Zezwól tylko agentom właściciela Seszata")
            : device.operator ? browserHere : t("View and control remote tabs", "Podgląd i sterowanie zdalnymi kartami");
          const toggle = roleSwitch(body, meta?.browserAccess ?? !meta?.household, label);
          toggle.dataset.focus = "browser:" + device.id;
          toggle.addEventListener("change", () => {
            const enabled = toggle.checked;
            toggle.checked = !enabled;
            saveRoles(fleet, { browser: { peer: device.id, enabled } });
          });
        }
      }
    }
    const workers = hosts.filter(h => h.services.includes("tools") && h.roles && !fleet.roles?.proposal);
    for (const worker of workers) {
      if (group.some(d => d.id === worker.id && d.blocked)) continue;
      const label = workers.length > 1 ? agentsHere + " · " + worker.name : agentsHere;
      const toggle = roleSwitch(body, worker.roles.agents, label);
      toggle.dataset.focus = "agents:" + worker.id;
      toggle.addEventListener("change", () => {
        const enabled = toggle.checked;
        toggle.checked = worker.roles.agents;
        setAgents(fleet, worker, enabled);
      });
    }
    const operators = group.filter(d => d.operator);
    for (const [index, device] of operators.entries()) {
      const label = operators.length > 1 ? privateName(device) || t(`Host ${index + 1}`, `Host ${index + 1}`) : "";
      if (fleetHost(device.id)?.services.includes("browser")) {
        browserRow(body, details, device, label || names.get(device.id));
      } else releaseRow(body, details, device, names.get(device.id), label);
    }
    const stores = new Set(), readers = new Set();
    for (const route of routes) {
      if (route.pending || !has(route.host) && !has(route.device)) continue;
      const host = names.get(route.host), peer = names.get(route.device);
      if (!host || !peer) continue;
      if (route.service === "tools") {
        const worker = fleetHost(route.host);
        if (!worker?.roles || fleet.roles?.proposal || !fleetHost(route.device)?.services.includes("tet")) continue;
        const label = has(route.host)
          ? t(`Tet on ${peer} can run agents on this computer.`, `Tet na komputerze ${peer} może tu uruchamiać agentów.`)
          : t(`Tet can run agents on ${host}.`, `Tet może uruchamiać agentów na komputerze ${host}.`);
        const revoke = button(revokeLabel, () => setAgents(fleet, worker, false));
        revoke.dataset.focus = `agents:${group[0].computer}:${route.id}`;
        body.append(line(element("bdi", label), revoke));
      } else if (route.service === "storage" && fleetHost(route.device)) {
        if (has(route.host)) readers.add(peer);
        if (has(route.device)) stores.add(host);
      } else if (route.service === "manage") {
        const label = t(`${peer} can manage ${host}.`, `${peer} może zarządzać komputerem ${host}.`);
        body.append(line(info(label, managementRevocationHint()), revokeButton(route, label, group[0].computer)));
      }
    }
    const list = new Intl.ListFormat(locale);
    if (stores.size) body.append(line(t(`This computer can read and write Space files on ${list.format(stores)}.`,
      `Ten komputer może odczytywać i zapisywać pliki Spaces na ${list.format(stores)}.`)));
    if (readers.size) body.append(line(t(`${list.format(readers)} can read and write Space files here.`,
      `${list.format(readers)} mogą tu odczytywać i zapisywać pliki Spaces.`)));
  }

  function revokeButton(route, label, id) {
    const revoke = button(revokeLabel, () => {
      if (window.confirm(t(`Revoke access? ${label}`, `Cofnąć dostęp? ${label}`))) run(() => sync.revoke(route.id));
    });
    revoke.dataset.focus = `revoke:${id}:${route.id}`;
    return revoke;
  }

  function showReading({ status, meters }, sample) {
    meters.replaceChildren(t("No reading", "Brak pomiaru"));
    if (!sample) {
      status.textContent = t("No reading", "Brak pomiaru");
      return;
    }
    const { sampledAt, cpuUtilization, totalMemoryBytes, availableMemoryBytes } = sample;
    const time = new Date(sampledAt).toLocaleTimeString(navigator.language);
    // A cached sample or a skewed host clock must not suggest live utilization.
    if (Math.abs(Date.now() - sampledAt) > 30_000) {
      meters.textContent = t("Outdated reading", "Pomiar nieaktualny");
      status.textContent = meters.textContent + " · " + time;
      return;
    }
    status.textContent = t("Sampled at ", "Pomiar ") + time;
    const gb = bytes => (bytes / 2 ** 30).toLocaleString(locale, { maximumFractionDigits: 1 });
    const used = totalMemoryBytes - availableMemoryBytes;
    const cpu = cpuUtilization === null ? "—" : Math.round(cpuUtilization * 100) + "%";
    const usage = element("span", "CPU " + cpu);
    if (cpuUtilization !== null) {
      const bar = element("progress");
      bar.value = cpuUtilization;
      bar.ariaLabel = "CPU";
      usage.append(bar);
    }
    meters.replaceChildren(usage,
      element("span", `RAM ${Math.round(100 * used / totalMemoryBytes)}% · ${gb(used)} / ${gb(totalMemoryBytes)} GB`));
  }

  // Preserve action feedback across presence changes, including a restart during rollback.
  const releases = new Map();
  let rollout, readingRollout;
  function showRollout() {
    const node = get("rollout");
    node.replaceChildren();
    node.classList.remove("error");
    if (rollout === null) message("rollout", t("Couldn’t check host updates. Retrying…",
      "Nie udało się sprawdzić aktualizacji hostów. Ponawiam próbę…"), true);
    if (!rollout) return;
    const { holder, busy, failures, failedBuilds } = rollout;
    const host = id => releases.get(id)?.name || t("Another host", "Inny host");
    node.append(holder
      ? t(`${host(holder.id)} is updating to build ${holder.build}`, `${host(holder.id)} aktualizuje się do wersji ${holder.build}`) +
        (holder.online ? "" : t(" (offline)", " (offline)"))
      : busy ? t("A host is updating", "Trwa aktualizacja hosta") : t("No updates in progress", "Brak trwających aktualizacji"));
    if (failedBuilds?.length) {
      const failed = element("span", t("Failed builds: ", "Nieudane wersje: ") + failedBuilds.map(build => {
        const name = releases.get(failures?.find(f => f.build === build)?.device)?.name;
        return name ? `${build} (${name})` : build;
      }).join(", "));
      failed.className = "unavailable";
      node.append(" · ", failed);
    }
  }

  let stun;
  function showStun() {
    get("stunChoice").hidden = stun === undefined;
    get("stun").checked = !!stun;
  }
  get("stun").addEventListener("change", () => {
    const enabled = get("stun").checked;
    run(async () => {
      try {
        await sync.setStun(enabled);
        stun = enabled;
      } finally { showStun(); }
    });
  });

  const noRollbackTarget = "Nothing to roll back: no armed release and no previous release.";
  function updateReason(reason) {
    switch (reason) {
      case "live-tabs": return t("Waiting for tabs to close", "Oczekiwanie na zamknięcie kart");
      case "worker-unavailable": return t("Browser unavailable", "Przeglądarka niedostępna");
      case "incompatible-runtime": return t("Waiting for a compatible runtime", "Oczekiwanie na zgodne środowisko");
      case "No newer compatible release is available.": return t(reason, "Brak nowszej zgodnej wersji.");
      case "This host has no service registered by setup.":
        return t(reason, "Na tym hoście nie zarejestrowano usługi.");
      case "A rollback is pending.":
        return t(reason, "Trwa przywracanie poprzedniej wersji.");
      case "An update attempt is in progress. Wait for its confirmation or roll it back.":
        return t(reason, "Trwa próba aktualizacji. Poczekaj na potwierdzenie lub cofnij aktualizację.");
      case noRollbackTarget:
        return t(reason, "Nie ma czego cofnąć. Brak wersji gotowej do uruchomienia i poprzedniej wersji.");
      case "Update now: no newer release is available.":
        return t(reason, "Nie ma nowszej wersji.");
    }
    const failed = /^Build (\d+) failed on another host\. Waiting for a newer release\.$/.exec(reason);
    if (failed) return t(reason, `Wersja ${failed[1]} zawiodła na innym hoście. Oczekiwanie na nowszą wersję.`);
    if (/^Build \d+ waits for the update slot, which another host holds\.$/.test(reason)) {
      return t("Waiting for another host to finish updating", "Oczekiwanie na zakończenie aktualizacji innego hosta");
    }
    const switched = /^Switched back from build (\d+) to build (\d+)\.$/.exec(reason);
    if (switched) return t(reason, `Przywrócono wersję ${switched[2]} zamiast ${switched[1]}.`);
    const disarmed = /^Disarmed build (\d+) and restored the databases it changed\.$/.exec(reason);
    if (disarmed) return t(reason, `Wycofano wersję ${disarmed[1]} i przywrócono zmienione bazy danych.`);
    return reason; // Preserve diagnostics and migration warnings from the host verbatim.
  }

  function releaseText(status, build) {
    const running = status?.running ?? build;
    const parts = [running == null ? t("Build unknown", "Nieznana wersja") : t(`Build ${running}`, `Wersja ${running}`)];
    if (status?.registered === false) parts.push(t("No registered service", "Brak zarejestrowanej usługi"));
    if (status?.armed != null) {
      if (running !== status.armed || !status.attempts) {
        parts.push(t(`Ready to start build ${status.armed}`, `Do uruchomienia: ${status.armed}`));
      }
      if (status.attempts) parts.push(t(`Attempt ${status.attempts}`, `Próba ${status.attempts}`));
    }
    if (status?.staged != null && status.staged !== status.armed) {
      parts.push(t(`Staged ${status.staged}`, `Pobrano wersję ${status.staged}`));
    }
    if (status?.rollback) parts.push(t("Rollback pending", "Oczekuje na przywrócenie"));
    else if (status?.rolledBack) parts.push(updateReason(status.rolledBack));
    if (status?.waiting) parts.push(updateReason(status.waiting));
    else if (status?.now) parts.push(t("Update requested", "Zlecono aktualizację"));
    return parts.join(" · ");
  }

  function browserRow(body, details, device, name) {
    const fleet = pairFleet;
    const panel = element("div");
    const summary = element("small");
    const notice = element("small");
    notice.setAttribute("role", "status");
    const refresh = button(t("Refresh", "Odśwież"), () => read());
    const content = element("div");
    panel.append(line(info(serviceNames.browser, name), refresh), summary, notice, content);
    body.append(panel);
    const available = () => panel.isConnected && details.open && signedIn() && !offline() &&
      !device.blocked && fleet === sync.fleet && !sync.routeError && !Hosts.managed;
    async function read(action = "status", target) {
      if (refresh.disabled || !details.open || !panel.isConnected) return;
      refresh.disabled = true;
      content.replaceChildren();
      notice.textContent = t("Checking…", "Sprawdzam…");
      let feedback = "";
      try {
        if (!available()) throw new Error();
        if (action !== "status") {
          try {
            const result = await sync.browserAdmin(fleet, device.id, action, target);
            if (action === "restart") feedback = result.accepted
              ? t("Restart requested", "Zlecono restart")
              : t("Restart skipped. Review the refreshed list.", "Pominięto restart. Sprawdź odświeżoną listę.");
            if (action === "update") feedback = result.accepted
              ? t("Update requested", "Zlecono aktualizację")
              : updateReason(result.reason || t("Update unavailable", "Aktualizacja niedostępna"));
          } catch {
            feedback = t("Couldn’t confirm the request.", "Nie udało się potwierdzić żądania.");
          }
        }
        if (!available()) return;
        const status = await sync.browserAdmin(fleet, device.id, "status");
        if (!available()) return;
        const { ai, runtime, tabs, liveTabs, managedImage } = status;
        const since = seconds => new Date(seconds * 1000).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
        const availability = !status.ready || status.offline ? t("Unavailable", "Niedostępna")
          : status.draining ? t("New tabs paused", "Wstrzymano otwieranie kart") : t("Ready", "Gotowa");
        const parts = [availability,
          "AI · " + releaseText(ai), runtime.active && "Firefox " + runtime.active.firefox.version + " · " + runtime.active.build,
          managedImage && t("Managed image", "Obraz zarządzany"),
          ai.pendingSince && t(`AI update waiting since ${since(ai.pendingSince)}`, `Aktualizacja AI czeka od ${since(ai.pendingSince)}`),
          runtime.pendingSince && t(`Browser update waiting since ${since(runtime.pendingSince)}`, `Aktualizacja przeglądarki czeka od ${since(runtime.pendingSince)}`),
          runtime.failed?.length > 0 && t(`Failed Browser build ${runtime.failed.at(-1)}`, `Nieudana aktualizacja przeglądarki do wersji ${runtime.failed.at(-1)}`),
          runtime.staged != null && t(`Runtime update pending: ${runtime.staged}`, `Oczekująca aktualizacja środowiska: ${runtime.staged}`),
          runtime.armed != null && t(`Runtime ready to start: ${runtime.armed}`, `Środowisko do uruchomienia: ${runtime.armed}`),
          t(`Open tabs: ${liveTabs ?? tabs.length}`, `Otwarte karty: ${liveTabs ?? tabs.length}`)];
        summary.textContent = parts.filter(Boolean).join(" · ");
        notice.textContent = feedback;
        if (managedImage === false) {
          const update = button(t("Update when idle", "Aktualizuj po zamknięciu kart"), () => read("update"));
          update.disabled = !canUpdateNow(ai) || ai.now;
          const restart = button(t("Restart…", "Uruchom ponownie…"), () => {
            if (available() && window.confirm(t(`Restart the browser on ${name}? All open tabs will close (${liveTabs}).`,
              `Uruchomić ponownie przeglądarkę na komputerze ${name}? Wszystkie otwarte karty zostaną zamknięte (${liveTabs}).`)))
              read("restart", status);
          });
          restart.disabled = !status.tabSet || status.pendingOpens !== 0 || status.draining !== false || ai.armed != null;
          content.append(line(update, restart));
          if (!status.tabSet && !status.offline) content.append(element("small",
            t("Tabs changed. Refresh before restarting.", "Lista kart się zmieniła. Odśwież ją przed restartem.")));
        }
        // An older Browser does not report how long a tab has been unused.
        for (const tab of tabs.toSorted((a, b) => (b.idle ?? 0) - (a.idle ?? 0))) {
          const title = tab.title || tab.origin || tab.tab;
          const holder = tab.private ? t("Private sign-in", "Prywatne logowanie") : tab.controller === "owner" &&
            (tab.owner === fleet.recipient ? t("You have control", "Ty sterujesz") :
              t("Another device has control", "Steruje inne urządzenie"));
          const used = tab.idle >= 60 && since(Date.now() / 1000 - tab.idle);
          const peer = fleet.devices[tab.peer]?.name || tab.peer;
          const close = button(t("Close tab", "Zamknij kartę"), () => read("close", tab));
          close.ariaLabel = close.textContent + " · " + title;
          content.append(line(info(title, [tab.origin !== title && tab.origin, peer, tab.thread,
            holder, tab.edited && t("Unsaved changes", "Niezapisane zmiany"), used && t(`Last used ${used}`, `Ostatnio używana ${used}`)].filter(Boolean).join(" · ")), close));
        }
      } catch {
        summary.textContent = t("Browser unavailable", "Przeglądarka niedostępna");
        notice.textContent = feedback;
      } finally {
        refresh.disabled = false;
      }
    }
    details.addEventListener("toggle", () => read());
  }

  function manageRoute(device) {
    if (!pairFleet || !signedIn() || offline() || Hosts.managed || sync.routeError || !device.online || device.blocked ||
        !fleetHost(device.id) || pairFleet !== sync.fleet) return;
    return sync.services.find(r => r.service === "manage" && !r.pending && r.device === pairFleet.recipient &&
      r.host === device.id && pairFleet.onlineRoutes?.includes(r.id))?.id;
  }

  function canUpdateNow(status) {
    return status?.registered && !status.rollback && status.armed == null &&
      (status.running == null || status.installed == null || status.running === status.installed);
  }

  function releaseRow(body, details, device, computer, label) {
    const { id } = device;
    const route = manageRoute(device);
    const state = releases.get(id) ?? {};
    state.name = label || computer;
    releases.set(id, state);
    if (state.route !== route) {
      state.route = route;
      state.status = state.readError = null;
    }
    const description = element("bdi");
    const feedback = element("small");
    feedback.setAttribute("role", "status");
    description.append(element("span"), feedback);
    const controls = element("div");
    controls.className = "actions";
    const row = line(description, controls);
    body.append(row);
    state.render = () => {
      const summary = releaseText(state.status, rollout?.builds?.[id]);
      description.firstChild.textContent = [label, summary, device.online === false && t("Offline", "Offline")].filter(Boolean).join(" · ");
      const notice = state.notice || state.readError || "";
      if (feedback.textContent !== notice) feedback.textContent = notice;
      feedback.className = state.error || state.readError ? "unavailable" : "";
      controls.hidden = !state.status?.registered;
      for (const control of controls.children) {
        control.disabled = control.dataset.focus === "now:" + id && !canUpdateNow(state.status);
        control.setAttribute("aria-disabled", String(control.disabled || !!state.pending));
      }
    };
    state.read = async () => {
      if (!route || state.pending || state.reading || !details.open || !row.isConnected || document.hidden || shown !== "fleet" ||
          get("roster").hidden || manageRoute(device) !== route) return;
      try {
        state.reading = Hosts.hostUpdate(route, "status");
        const status = await state.reading;
        if (state.route !== route) return;
        state.status = status;
        state.readError = "";
        // The report itself explains an attempt or a pending rollback. A missing
        // rollback target is only explained by the refusal, so keep it until that changes.
        if (!state.noTarget || !status.registered || status.armed != null || status.previous != null ||
            status.rollback || status.rolledBack) {
          state.error = false;
          state.notice = "";
        }
      } catch {
        if (state.route !== route) return;
        state.status = null;
        state.readError = t("Couldn’t read update status. Retrying…", "Nie udało się sprawdzić aktualizacji. Ponawiam próbę…");
      } finally {
        state.reading = null;
        state.render();
      }
    };
    if (!route) return state.render();
    details.addEventListener("toggle", state.read);
    for (const [operation, text] of [["now", t("Update now", "Aktualizuj teraz")], ["rollback", t("Roll back", "Cofnij aktualizację")]]) {
      const control = button(text, async () => {
        // The route serves one management channel. Recheck eligibility after a concurrent poll.
        if (state.reading) await state.reading.catch(() => {});
        const available = () => !state.pending && !state.reading && row.isConnected && manageRoute(device) === route &&
          state.status?.registered && (operation !== "now" || canUpdateNow(state.status));
        if (!available()) return;
        const target = label ? `${computer} (${label})` : computer;
        if (operation === "rollback" && !window.confirm(t(`Roll back the host on ${target}? The host will restart.`,
          `Cofnąć aktualizację hosta na komputerze ${target}? Host uruchomi się ponownie.`))) return;
        if (!available()) return;
        state.pending = true;
        state.error = false;
        state.noTarget = false;
        state.notice = t("Sending request…", "Wysyłam żądanie…");
        state.render();
        try {
          const result = await Hosts.hostUpdate(route, operation);
          state.error = !result.accepted;
          state.noTarget = result.reason === noRollbackTarget;
          state.notice = !result.accepted ? updateReason(result.reason) : operation === "rollback"
            ? t("Rollback requested. Waiting for restart…", "Zlecono przywrócenie wersji. Oczekiwanie na restart…")
            : t("Update requested", "Zlecono aktualizację");
        } catch {
          state.error = true;
          state.notice = t("Couldn’t confirm the request. Check the host’s status.", "Nie udało się potwierdzić żądania. Sprawdź stan hosta.");
        } finally {
          state.pending = false;
          state.render();
        }
      });
      control.dataset.focus = operation + ":" + id;
      control.ariaLabel = text + " · " + (label || computer);
      controls.append(control);
    }
    state.render();
  }

  async function refreshReleases() {
    const fleet = pairFleet;
    if (!fleet || fleet !== sync.fleet || document.hidden || shown !== "fleet" ||
        get("roster").hidden || get("hardware").hidden || offline()) return;
    for (const state of releases.values()) state.read();
    if (readingRollout === fleet) return;
    readingRollout = fleet;
    const status = await sync.fleetStatus().catch(() => null);
    if (readingRollout !== fleet) return;
    readingRollout = null;
    if (fleet !== sync.fleet || controller.signal.aborted) return;
    if (status && !busy) {
      stun = status.stun;
      showStun();
    }
    const updates = status && status.updates;
    if (JSON.stringify(rollout) === JSON.stringify(updates)) return;
    rollout = updates;
    showRollout();
    for (const state of releases.values()) state.render();
  }

  let readings = [];
  async function refreshLoad() {
    refreshReleases();
    const fleet = pairFleet;
    const rows = readings;
    if (!fleet || fleet !== sync.fleet || !rows.length || document.hidden || shown !== "fleet" ||
        get("roster").hidden || get("refreshLoad").disabled) return;
    get("refreshLoad").disabled = true;
    await Promise.all(rows.map(async row => {
      for (const route of row.routes) {
        const sample = await sync.hostLoad(route).catch(() => null);
        if (controller.signal.aborted || fleet !== sync.fleet || rows !== readings || document.hidden ||
            shown !== "fleet" || get("roster").hidden) return;
        if (sample) return showReading(row, sample);
      }
      showReading(row, null);
    }));
    if (rows === readings) get("refreshLoad").disabled = false;
  }
  get("refreshLoad").addEventListener("click", refreshLoad);

  const deviceKinds = {
    browser: t("Browser", "Przeglądarka"),
    mobile: t("Mobile app", "Aplikacja mobilna"),
    host: "Host",
    "browser-host": serviceNames.browser,
    storage: t("Storage", "Magazyn plików"),
  };
  function deviceEditor(id, name, kind) {
    const box = element("div");
    box.className = "actions device-editor";
    const edit = button(t("Edit name and type", "Zmień nazwę i typ"), () => {
      const input = element("input");
      input.type = "text";
      input.autocomplete = "off";
      input.maxLength = 60;
      input.value = name ?? "";
      const type = element("select");
      for (const [value, label] of Object.entries(deviceKinds)) type.append(option(label, value));
      type.value = kind;
      const nameLabel = element("label", t("Private name", "Prywatna nazwa"));
      nameLabel.className = "grow";
      nameLabel.append(input);
      const typeLabel = element("label", t("Device type", "Typ urządzenia"));
      typeLabel.append(type);
      const save = button(t("Save", "Zapisz"), () => {
        if (offline()) return message("status", messages.offline, true);
        const fleet = pairFleet;
        const meta = { name: input.value.trim(), kind: type.value };
        run(async () => {
          if (!save.isConnected || fleet !== sync.fleet || !signedIn() || offline() ||
              !sync.devices.some(d => d.id === id && !d.blocked)) return;
          await sync.setFleetDevice(id, meta);
          if (box.isConnected) box.replaceWith(deviceEditor(id, meta.name, meta.kind));
        });
      });
      save.className = "primary";
      const validate = () => {
        save.disabled = !input.value.trim() || (input.value.trim() === name && type.value === kind);
      };
      input.addEventListener("input", validate);
      type.addEventListener("change", validate);
      validate();
      const cancel = button(t("Cancel", "Anuluj"), () => {
        box.replaceChildren(edit);
        edit.focus();
      });
      box.replaceChildren(nameLabel, typeLabel, save, cancel);
      input.focus();
    });
    edit.className = "plain";
    edit.dataset.focus = "edit:" + id;
    box.append(edit);
    return box;
  }

  function deviceState(devices) {
    const active = devices.filter(d => !d.blocked);
    const known = active.filter(d => d.online !== undefined);
    const online = known.some(d => d.online);
    const state = !active.length ? t("Blocked", "Zablokowano") : online ? "Online" :
      known.length ? "Offline" : t("Unknown", "Brak danych");
    const badge = element("small", state);
    badge.className = online ? "online" : "offline";
    return badge;
  }

  function removeButton(label, question, devices, key) {
    const fleet = pairFleet;
    const remove = button(label, () => {
      if (!window.confirm(question)) return;
      run(async () => {
        if (sync.fleet !== fleet || !sync.canApprove) return;
        // Connect also removes operators approved by a browser. Retire hosts and their pins first.
        for (const device of devices.toSorted((a, b) => Number(!!b.operator) - Number(!!a.operator))) {
          if (sync.fleet?.recipient !== fleet.recipient || sync.fleet.owner !== fleet.owner || !sync.canApprove ||
              !sync.devices.some(d => d.id === device.id && d.canRemove && d.computer === device.computer &&
                d.session === device.session && d.here === device.here)) throw Object.assign(new Error(), { status: 409 });
          if (device.here) await sync.disconnect();
          else await sync.remove(device.id);
        }
      });
    });
    remove.disabled = devices.some(d => !d.canRemove);
    remove.dataset.focus = key;
    remove.className = "danger";
    return remove;
  }

  function deviceDetails(device, routes, editors) {
    const { id, operator, blocked, here, manager, sidebar } = device;
    const kind = device.kind ?? pairFleet.devices[id]?.kind ?? (operator ? "host" : "browser");
    const name = privateName(device);
    const roles = [deviceKinds[kind], operator && "Operator", manager && t("Manage devices", "Zarządzanie urządzeniami"),
      sidebar && t("Tab access", "Dostęp do kart"), ...(fleetHost(id)?.services ?? []).map(s => serviceNames[s])];
    const box = element("div");
    box.dataset.id = id;
    box.append(line(info(name || deviceKinds[kind], roles.filter(Boolean).join(" · ")), deviceState([device])), element("code", id));
    if (device.unlisted) return box;
    if (!blocked) box.append(editors.get(id) ?? deviceEditor(id, name, kind));
    for (const route of routes) {
      if (route.device !== id && route.host !== id) continue;
      const peer = deviceName(route.device === id ? route.host : route.device);
      const label = `${serviceNames[route.service]} ${route.device === id ? "←" : "→"} ${peer}`;
      if (route.pending) {
        box.append(line(element("bdi", label), element("small", t("Revocation pending", "Trwa cofanie dostępu"))));
      } else if (route.service !== "manage" && route.service !== "tools" &&
          route.service !== "browser" && !(route.service === "storage" && fleetHost(route.device))) {
        box.append(line(element("bdi", label), sync.canApprove ? revokeButton(route, label, id)
          : element("small", t("Granted", "Dostęp nadany"))));
      }
    }
    if (sync.canApprove && !here && !device.session) {
      const target = deviceName(id);
      box.append(removeButton(t("Remove device", "Usuń urządzenie"),
        t(`Remove ${target} and the operators it approved? Downloaded data stays on the device.`,
          `Usunąć ${target} i zatwierdzonych przez to urządzenie operatorów? Pobrane dane pozostaną na urządzeniu.`), [device], "remove:" + id));
    }
    return box;
  }

  function computerRow(id, group, routes, names, editors) {
    const fleet = pairFleet;
    const hosts = group.map(d => fleetHost(d.id)).filter(Boolean);
    const services = new Set(hosts.flatMap(h => h.services));
    const browser = group.find(d => !d.operator && !fleetHost(d.id));
    const here = group.some(d => d.here);
    const name = names.get(group[0].id);
    const meta = fleet.devices[id];
    const roles = [
      browser && (browser.kind === "mobile" ? deviceKinds.mobile : browserLabel),
      services.has("host") && t("Runs agents", "Uruchamia agentów"),
      hosts.some(h => h.roles?.home) && tetHome,
      services.has("tools") && !services.has("host") && serviceNames.tools,
      services.has("browser") && serviceNames.browser,
      services.has("storage") && t("Stores Space files", "Przechowuje pliki Spaces"),
      meta?.household && sharedLabel,
    ].filter(Boolean);
    const title = info(name, roles.join(" · "));
    if (here) {
      const tag = element("span", thisComputer);
      tag.className = "tag";
      title.firstChild.append(tag);
    }
    const meters = element("small", t("No reading", "Brak pomiaru"));
    meters.className = "load";
    const kind = here ? "computer" : browser ? browser.kind || "browser" : services.has("storage") ? "storage" : "fleet";
    const details = disclosure(id, icon(kind), title, deviceState(group), meters);
    const body = element("div");
    body.className = "detail";
    accessRows(body, details, group, routes, names);
    if ((meta || browser) && !group.every(d => d.blocked)) {
      const shared = roleSwitch(body, !!meta?.household, t("Mark as shared with household", "Oznacz jako wspólny dla domowników"));
      shared.dataset.focus = "household:" + id;
      shared.addEventListener("change", () => {
        const household = shared.checked;
        shared.checked = !!meta?.household;
        run(() => {
          if (sync.fleet !== fleet || !signedIn()) return;
          return sync.setFleetDevice(id, { name, kind: meta?.kind ?? browser?.kind ?? (browser ? "browser" : "host"), household });
        });
      });
    }
    if (browser) browserSync(browser, body);
    const tech = disclosure("tech-" + id, technical);
    for (const device of group) tech.append(deviceDetails(device, routes, editors));
    body.append(tech);
    const load = sync.services.filter(r => r.device === fleet.recipient && !r.pending &&
      ["host", "tet", "storage"].includes(r.service) && group.some(d => d.id === r.host && !d.blocked && d.online !== false));
    if (load.length && !offline() && !sync.routeError) {
      const status = element("small", t("Waiting for a reading…", "Czekam na pomiar…"));
      tech.append(status);
      readings.push({ routes: load.map(r => r.id), status, meters });
    }
    if (sync.canApprove) {
      const remove = removeButton(t("Remove computer", "Usuń komputer"),
        t(`Remove ${name} and all its devices, including any operators they approved? Downloaded data stays on the computer.`,
          `Usunąć komputer ${name} wraz ze wszystkimi urządzeniami i zatwierdzonymi przez nie operatorami? Pobrane dane pozostaną na komputerze.`), group, "computer:" + id);
      const actions = line(remove);
      actions.classList.add("end");
      if (remove.disabled) actions.prepend(element("small", group.some(d => d.manager)
        ? t("Fleet was set up here. Update Nostreka on this computer and unlock Fleet with the passphrase before removing it.",
          "Tu skonfigurowano Flotę. Zanim usuniesz ten komputer, zaktualizuj na nim Nostrekę i odblokuj Flotę frazą.")
        : t("Remove it from a computer without a protected space.", "Usuń go z komputera bez chronionej przestrzeni.")));
      body.append(actions);
    }
    details.append(body);
    const item = element("li");
    item.append(details);
    return item;
  }

  function renderStatus(names, devices, channels) {
    const fleet = pairFleet;
    const name = names.get(fleet.recipient);
    message("computerName", name ? "· " + name : "");
    for (const service of ["tet", "storage", "host"]) {
      const hosts = fleet.hosts.filter(h => h.services.includes(service) &&
        (service !== "tet" || !h.roles || h.roles.home));
      const caption = [...new Set(hosts.map(h => names.get(h.id)))].join(", ");
      const box = info(serviceNames[service], caption || t("No host", "Brak hosta"));
      let working = 0;
      for (const host of hosts) {
        const device = devices.find(d => d.id === host.id);
        const route = sync.services.find(r => !r.pending && r.device === fleet.recipient && r.service === service &&
          r.host === host.id && (service !== "tet" || !sync.tetRouteId || r.id === sync.tetRouteId));
        const channel = route && channels.find(c => c.routeId === route.id);
        if (route && !offline() && !sync.routeError && !device?.blocked && device?.online !== false &&
            fleet.onlineRoutes?.includes(route.id) && (service !== "tet" || Hosts.catalog?.available !== false) &&
            (!channel || channel.ready && !channel.denied)) working++;
      }
      const ok = working && working === hosts.length;
      const state = ok ? t("Working", "Działa") : working ? t("Partially available", "Działa częściowo") :
        hosts.length ? t("Unavailable", "Niedostępne") : t("Not set up", "Nie skonfigurowano");
      const status = element("small", state);
      status.prepend(icon(ok ? "ok" : "warning"));
      status.className = ok ? "working" : "unavailable";
      box.append(status);
      get("serviceStatus").append(box);
    }
  }

  function lastUse(time, showTime = false) {
    const date = new Date(time);
    if (!Number.isFinite(time) || !Number.isFinite(date.getTime())) return t("Last use unknown", "Brak daty użycia");
    const clock = showTime ? date.toLocaleTimeString(navigator.language, { hour: "2-digit", minute: "2-digit" }) : "";
    const days = Math.max(0, Math.round((new Date().setHours(0, 0, 0, 0) - date.setHours(0, 0, 0, 0)) / 86400000));
    const when = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-days, "day");
    return t("Last used ", "Ostatnio używano ") + when + (clock ? " · " + clock : "");
  }

  function renderSessions(sessions, routes, editors) {
    const list = get("sessionList");
    const n = sessions.length;
    if (!n) return list.append(element("p", t("No active sessions", "Brak aktywnych sesji")));
    sessions.sort((a, b) => b.lastUsed - a.lastUsed);
    const count = t(n === 1 ? "session" : "sessions",
      { one: "sesja", few: "sesje", many: "sesji" }[new Intl.PluralRules("pl").select(n)]);
    const name = d => privateName(d) || (d.kind === "mobile" ? deviceKinds.mobile : t("Web browser", "Przeglądarka internetowa"));
    const title = `${n} ${count} · ${lastUse(sessions[0].lastUsed).toLowerCase()}`;
    const byName = Map.groupBy(sessions, name);
    const caption = [...byName.keys()].slice(0, 2);
    const more = byName.size - caption.length;
    if (more) caption.push(t(`+${more} more`, `+${more} więcej`));
    const details = disclosure("sessions", icon("globe"), info(title, caption.join(" · ")));
    const body = element("div");
    body.className = "detail";
    const tech = disclosure("session-tech", technical);
    for (const session of sessions) {
      const label = name(session);
      const last = lastUse(session.lastUsed, byName.get(label).length > 1);
      const row = line(icon(session.kind === "mobile" ? "mobile" : "globe"), info(label, last));
      if (sync.canApprove) row.append(removeButton(t("Log out", "Wyloguj"),
        t(`Log out of ${label}?`, `Wylogować z sesji ${label}?`) + "\n" + last, [session], "logout:" + session.id));
      body.append(row);
      tech.append(deviceDetails(session, routes, editors));
    }
    body.append(tech);
    const footer = line(element("small", t("Sessions expire after 30 days of inactivity.", "Sesje wygasają po 30 dniach bezczynności.")));
    if (sync.canApprove) footer.append(removeButton(t("Log out all", "Wyloguj wszystkie"),
      t("Log out all sessions? Installed computers stay connected.", "Wylogować wszystkie sesje? Zainstalowane przeglądarki pozostaną połączone."), sessions, "logout-all"));
    body.append(footer);
    details.append(body);
    list.append(details);
  }

  function renderMissing() {
    for (const host of pairFleet.unlistedHosts) {
      const title = info(host.name + " · " + t("Missing from Connect", "Brak w Connect"),
        t("Fleet still has this host’s saved ID. Removing it won’t affect other computers.",
          "Flota wciąż ma zapisany identyfikator tego hosta. Jego usunięcie nie wpłynie na inne komputery."));
      const tech = disclosure("missing-" + host.id, technical);
      tech.append(element("code", host.id));
      title.append(tech);
      const row = line(icon("warning"), title);
      if (sync.canApprove) {
        const remove = button(t("Remove", "Usuń"), () => {
          if (window.confirm(t(`Remove the saved ID for ${host.name}? If this host returns, you’ll need to pair it again.`,
            `Usunąć zapisany identyfikator hosta ${host.name}? Jeśli host wróci, trzeba będzie ponownie go sparować.`))) {
            run(() => sync.removeUnlistedHost(host.id));
          }
        });
        remove.className = "danger";
        remove.dataset.focus = "missing:" + host.id;
        row.append(remove);
      }
      get("missingHosts").append(row);
    }
  }

  let devicesKey, editorScope, renderedFleet;
  function renderDevices() {
    renderRoleReview();
    const fleet = pairFleet;
    const devices = signedIn() ? [...sync.devices] : [];
    // A host added a moment ago may not be in the directory listing yet.
    for (const host of fleet?.hosts ?? []) {
      if (!devices.some(d => d.id === host.id)) {
        const online = sync.services.some(r => r.host === host.id && fleet.onlineRoutes?.includes(r.id));
        devices.push({ id: host.id, computer: fleet.devices[host.id]?.computer ?? host.id, operator: true, online, unlisted: true });
      }
    }
    const channels = Hosts.allHosts().filter(h => h.routeId).map(({ routeId, ready, denied }) => ({ routeId, ready, denied }));
    const key = JSON.stringify([devices, fleet, offline(), sync.routeError, sync.tetRouteId, channels, Hosts.catalog?.available,
      fleet && [sync.services, sync.canApprove, sync.protectedSidebar, sync.sharing,
        devices.map(d => Object.keys(collections).map(name => sync.access(name, d.id)))]]);
    if (renderedFleet === fleet && key === devicesKey) return;
    renderedFleet = fleet;
    devicesKey = key;
    const roster = get("roster");
    const scope = fleet && JSON.stringify([fleet.owner, fleet.recipient, sync.canApprove]);
    const editors = new Map();
    const focused = document.activeElement;
    const focusKey = scope && editorScope === scope && focused?.dataset.focus;
    const open = new Set();
    if (scope && editorScope === scope) {
      for (const editor of roster.querySelectorAll(".device-editor:has(input)")) {
        editors.set(editor.closest("[data-id]").dataset.id, editor);
      }
      for (const item of roster.querySelectorAll("details[open][data-key]")) open.add(item.dataset.key);
    }
    if (editorScope !== scope) {
      releases.clear();
      rollout = readingRollout = stun = undefined;
      showStun();
    }
    for (const id of releases.keys()) {
      if (!devices.some(d => d.id === id && d.operator && !d.session)) releases.delete(id);
    }
    get("rollout").replaceChildren();
    editorScope = scope;
    readings = [];
    const list = get("devices");
    list.replaceChildren();
    get("serviceStatus").replaceChildren();
    get("sessionList").replaceChildren();
    get("missingHosts").replaceChildren();
    message("computerName", "");
    const reviewing = !!fleet?.roles?.proposal && fleet.hosts.some(h => !h.roles);
    get("thisComputer").hidden = get("sessions").hidden = !fleet || reviewing;
    get("hardware").hidden = reviewing || !fleet && !devices.length;
    message("devicesTitle", fleet ? t("Computers", "Komputery") : t("Devices", "Urządzenia"));
    if (!fleet) {
      for (const device of devices) {
        const item = element("li");
        item.className = "row";
        item.append(element("code", device.id), deviceState([device]));
        list.append(item);
      }
    } else if (!reviewing) {
      const sessions = devices.filter(d => d.session);
      const groups = Map.groupBy(devices.filter(d => !d.session), d => d.computer);
      const names = new Map(sessions.map(d => [d.id, privateName(d) || t("Session", "Sesja")]));
      for (const [id, group] of groups) {
        const name = fleet.devices[id]?.name || group.map(privateName).find(Boolean) ||
          (group.some(d => d.operator) ? "Host" : browserLabel);
        for (const d of group) names.set(d.id, name);
      }
      const routes = sync.services
        .filter(r => !fleet.unlistedHosts.some(h => h.id === r.host || h.id === r.device));
      renderStatus(names, devices, channels);
      for (const [id, group] of groups) list.append(computerRow(id, group, routes, names, editors));
      showRollout();
      renderSessions(sessions, routes, editors);
    }
    if (fleet) renderMissing();
    for (const item of roster.querySelectorAll("details[data-key]")) item.open = open.has(item.dataset.key);
    if (roster.contains(focused)) focused.focus({ preventScroll: true });
    else if (focusKey) roster.querySelector(`[data-focus="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
    get("refreshLoad").hidden = !readings.length && (!releases.size || reviewing || !fleet);
    get("refreshLoad").disabled = false;
    refreshLoad();
  }

  function offline() {
    return !!pollError || Services.io.offline || sync.status === "offline";
  }

  function assignmentStep() {
    if (!Hosts.canSwitch || (signedIn() && !sync.fleet && !sync.canSetupFleet)) return null;
    if (Hosts.switching()) return "undo";
    if (Hosts.usingConnect) return "previous";
    if (!Hosts.managed || !signedIn() || !sync.fleet || sync.protectedSidebar) return null;
    return sync.checkedHosts?.length ? "switch" : "check";
  }

  function renderAssignments() {
    const action = assignmentStep();
    get("assignments").hidden = !action;
    const list = get("verified");
    list.replaceChildren();
    list.hidden = action !== "switch";
    if (!action) return;
    if (action === "switch") {
      for (const host of sync.checkedHosts) list.append(element("li", host.name));
      if (sync.checkedHome) list.append(element("li", t("Tet home", "Dom Teta")));
    }
    const control = get("assignment");
    control.dataset.step = action;
    control.disabled = (action === "check" || action === "switch") && offline();
    message("assignment", {
      check: t("Check Connect access", "Sprawdź dostęp przez Connect"),
      switch: t("Use Connect after restart", "Użyj Connect po restarcie"),
      previous: t("Use previous assignments after restart", "Przywróć poprzednie przypisania po restarcie"),
      undo: t("Cancel change", "Anuluj zmianę"),
    }[action]);
    message("assignmentHint", {
      check: t("Link your assigned hosts and Tet home first. Checking won’t change your settings.",
        "Najpierw połącz przypisane hosty i dom Teta. Sprawdzenie nie zmienia ustawień."),
      switch: t("Connect matches your current assignments.", "Connect ma dostęp do tych samych hostów."),
      previous: t("To switch back, keep your previous configuration and credentials.",
        "Aby wrócić, zachowaj poprzednią konfigurację i dane logowania."),
      undo: Hosts.usingConnect ? t("Restart Nostreka to restore previous assignments.", "Uruchom Nostrekę ponownie, żeby przywrócić poprzednie przypisania.")
        : t("Restart Nostreka to use Connect.", "Uruchom Nostrekę ponownie, żeby używać Connect."),
    }[action]);
  }
  get("assignment").addEventListener("click", event => {
    const action = event.currentTarget.dataset.step;
    const checked = sync.checkedHosts;
    if (event.detail > 1 || action !== assignmentStep()) return;
    run(() => {
      if (action !== assignmentStep()) return;
      if (action === "undo") return sync.switchAfterRestart(Hosts.usingConnect);
      if (action === "previous") return sync.switchAfterRestart(false);
      if (offline()) return;
      if (action === "check") return sync.checkAccess();
      if (action === "switch" && checked === sync.checkedHosts) return sync.switchAfterRestart(true);
    }, t("Checking assignments…", "Sprawdzam przypisania…"),
      t("Check that the same hosts and Tet home are online and accessible.",
        "Sprawdź, czy te same hosty i dom Teta są online i masz do nich dostęp."));
  });

  function syncStep() {
    if (sync.protectedSidebar) return "protected";
    if (!signedIn()) return "devices";
    if (sync.status === "unlock") return "unlock";
    if (!sync.canShare) {
      if (assignmentStep()) return "assignments";
      return Hosts.canSwitch && Hosts.managed ? "unlock" : "unavailable";
    }
    if (sync.sharing) return "pause";
    if (sync.sidebar && !sync.pendingSidebar) return "resume";
    if (!sync.fleet || sync.fleet.recipient !== sync.identity.id) return "unlock";
    if (sync.pendingSidebar) return "merge";
    return sync.canJoinSidebar ? "allow" : "start";
  }

  const sharedTabs = t(
    "Sync includes tabs with full URLs, Essentials, folders and Split View layouts. Closing a tab or deleting a folder affects all synced computers.",
    "Synchronizacja obejmie karty z pełnymi adresami, Essentials, foldery i układy Split View. Zamknięcie karty lub usunięcie folderu zadziała na wszystkich synchronizowanych komputerach.");
  const hints = {
    protected: t("This profile contains a protected space. Sync can’t transfer its lock. Bookmarks and history are paused too. Earlier copies may still be accessible.",
      "Ten profil zawiera chronioną przestrzeń. Synchronizacja nie przenosi jej blokady. Zakładki i historia też są wstrzymane. Wcześniejsze kopie mogą nadal być dostępne."),
    devices: t("Connect this computer in Fleet.", "Połącz ten komputer we Flocie."),
    assignments: t("Check your host assignments in Fleet before syncing.", "Przed synchronizacją sprawdź przypisania hostów we Flocie."),
    unavailable: t("Sync is unavailable with the current host configuration.", "Obecna konfiguracja hostów nie pozwala na synchronizację."),
    unlock: t("Unlock Fleet to choose what to sync.", "Odblokuj Flotę, żeby wybrać dane do synchronizacji."),
    allow: t("This browser will get access to shared tabs. You can merge them later.",
      "Ta przeglądarka uzyska dostęp do wspólnych kart. Możesz je scalić później."),
    start: sharedTabs, merge: sharedTabs,
    pause: t("Pausing also stops bookmark and history sync on this computer.",
      "Wstrzymanie synchronizacji obejmie też zakładki i historię na tym komputerze."),
    resume: t("Your settings are saved. Changes made while paused will sync when you resume.",
      "Ustawienia zostały zachowane. Po wznowieniu zsynchronizujemy zmiany z czasu przerwy."),
  };
  const labels = {
    devices: t("Open Fleet", "Otwórz Flotę"),
    assignments: t("Show assignments", "Pokaż przypisania"),
    unlock: t("Unlock Fleet", "Odblokuj Flotę"),
    allow: t("Allow sync on this browser", "Zezwól tej przeglądarce na synchronizację"),
    start: t("Start syncing tabs", "Włącz synchronizację kart"),
    merge: t("Merge tabs", "Scal karty"),
    pause: t("Pause sync", "Wstrzymaj synchronizację"),
    resume: t("Resume sync", "Wznów synchronizację"),
  };

  function renderSync() {
    const current = syncStep();
    const paused = current === "protected" || current === "resume";
    message("syncTitle", paused ? t("Sync paused", "Synchronizacja wstrzymana")
      : current === "merge" ? t("Access granted", "Masz dostęp do wspólnych kart")
      : current === "pause" ? t("Tab sync is on", "Synchronizacja kart włączona")
      : t("Sync on this computer", "Synchronizacja na tym komputerze"));
    const setup = current === "unlock" && sync.needsFleetSetup;
    message("syncHint", setup ? t("Set up Fleet before syncing tabs.", "Przed synchronizacją kart skonfiguruj Flotę.") : hints[current]);
    const control = get("sidebar");
    control.dataset.step = current;
    control.hidden = !labels[current];
    control.disabled = !["devices", "unlock", "assignments", "pause"].includes(current) && offline();
    control.classList.toggle("primary", current !== "pause");
    message("sidebar", setup ? t("Set up Fleet", "Skonfiguruj Flotę") : labels[current] || "");
    get("syncSettings").hidden = current !== "pause" && current !== "resume";
    const unavailable = [];
    for (const [name, label] of Object.entries(collections)) {
      const { enabled, granted, canGrant } = sync.access(name);
      get(name).checked = enabled;
      get(name).disabled = current !== "pause" || offline() || !sync.fleet || !(granted || canGrant);
      if (current === "pause" && !granted && !canGrant) unavailable.push(label);
    }
    message("grantHint", current !== "pause" ? "" : !sync.fleet
      ? t("Unlock Fleet to manage access.", "Odblokuj Flotę, żeby zarządzać dostępem.")
      : unavailable.length ? unavailable.join(" · ") + " — " + t(
        "Grant access in Fleet on a computer that already syncs this data.",
        "Nadaj dostęp we Flocie na komputerze, który już synchronizuje te dane.") : "");
  }

  get("sidebar").addEventListener("click", event => {
    // A second click on Allow must never count as a decision to merge.
    const current = event.currentTarget.dataset.step;
    if (event.detail > 1 || current !== syncStep()) return;
    if (["devices", "unlock", "assignments"].includes(current)) {
      show("fleet");
      if (current === "unlock" && !get("fleetLocked").hidden) get("passphrase").focus();
      if (current === "assignments") get("assignments").scrollIntoView({ block: "nearest" });
      return;
    }
    const recipient = sync.identity?.id;
    run(() => {
      if (!recipient || sync.identity?.id !== recipient || current !== syncStep()) return;
      if (current === "pause") return sync.pause();
      if (offline()) return;
      if (current === "allow") return sync.allowFleet({ recipient, sidebar: true });
      if (["start", "merge", "resume"].includes(current)) return sync.start(true);
    }, t("Saving…", "Zapisuję…"));
  });

  for (const [name, title] of Object.entries(collections)) {
    message(name + "Title", title);
    get(name).addEventListener("change", () => {
      const enabled = get(name).checked;
      const recipient = sync.identity?.id;
      run(() => {
        if (!recipient || sync.identity?.id !== recipient || !signedIn() || !sync.sharing || !sync.fleet || offline()) return;
        const access = sync.access(name);
        if (access.enabled !== enabled && (access.granted || access.canGrant)) {
          return sync.enableCollection(name, enabled);
        }
      }, t("Saving…", "Zapisuję…"));
    });
  }

  // Conversation grants supply the entire overview even when Fleet is locked.
  let limitsKey, limitsSession, reloadLimits;
  async function renderLimits() {
    const visible = shown === "usage";
    const tet = modelAccess()?.homeEnvironmentId && Hosts.catalog?.available;
    const key = visible && JSON.stringify([tet, Hosts.allHosts().map(h => [h.environmentId, h.name, h.ready, h.denied])]);
    if (key === limitsKey) return;
    limitsKey = key;
    limitsSession?.abort();
    reloadLimits = null;
    if (!visible) return get("usageLimits").replaceChildren();
    const { signal } = limitsSession = new AbortController();
    const { limits } = await import("./usage.js");
    if (signal.aborted) return;
    reloadLimits = limits(get("usageLimits"), () => Hosts.broker("usageLimits"), signal, tet && (() => show("models")));
  }

  function otherComputers(signal) {
    const others = [];
    if (selectedComputer && Hosts.host.enabled && Hosts.host.ready) others.push({
      name: t("This computer", "Ten komputer"), read: input => Hosts.usageSummary(undefined, input, signal),
    });
    for (const route of sync.services) {
      if (route.service !== "manage" || route.host === selectedComputer || route.pending || route.device !== pairFleet?.recipient) continue;
      others.push({ name: deviceName(route.host), read: input => Hosts.usageSummary(route.id, input, signal) });
    }
    return others;
  }

  const providerDetails = get("providerDetails");
  function managementRevocationHint() {
    return t("The next Fleet unlock with the passphrase restores access. Remove the device from Fleet to end access permanently.",
      "Kolejne odblokowanie Floty frazą przywróci dostęp. Aby odebrać go na stałe, usuń urządzenie z Floty.");
  }
  const providerList = get("providerList");
  const refreshManagement = get("refreshManagement");
  let selectedComputer = "", requestedComputer, managementKey, chipsKey, page, panel, auth;
  let latestReadId = 0, reading = false;
  let mcpSession, mcpView;
  let storageSession, storageView;
  message("providerModel", t("You can change the model and provider in Pro.",
    "Model i dostawcę możesz zmienić w widoku Pro."));
  message("refreshManagement", t("Check again", "Sprawdź ponownie"));
  const states = {
    ready: t("Ready", "Gotowy"),
    login: t("Sign in required", "Wymaga logowania"),
    disabled: t("Disabled", "Wyłączony"),
    missing: t("Not installed", "Niezainstalowany"),
    missingSdk: t("Needs setup", "Wymaga konfiguracji"),
    unavailable: t("Unavailable", "Niedostępny"),
    warning: t("Needs attention", "Wymaga uwagi"),
    error: t("Error", "Błąd"),
  };

  // One switcher and one live channel for all per-computer sections. A page
  // declares its required methods and drops any per-host state on disconnect.
  let usageSession, readUsage, providerUsage;
  const managedPages = {
    providers: {
      details: providerDetails,
      hint: t("Sign-in sessions stay on the selected computer.", "Sesje logowania pozostają na wybranym komputerze."),
      read: readProviders,
      notify(state) { if (auth?.instanceId === state.instanceId) renderAuth(state); },
      clear() {
        auth = null;
        if (progressTimer) clearTimeout(progressTimer);
        setup = null;
        providerTools.hidden = true;
        if (providerDialog.open) providerDialog.close();
        reading = false;
        providerList.replaceChildren();
        providerUsage = null;
      },
    },
    usage: {
      details: get("usageDetails"),
      requires: ["getUsageLimits", "server.getUsageSummary", "setHostSettings", "setProviderUsageAccess", "provider.consumeResetCredit"],
      async read(refresh, current) {
        if (!readUsage) {
          const { managedUsage } = await import("./usage.js");
          if (current !== panel) return;
          const { signal } = usageSession = new AbortController();
          readUsage = managedUsage(this.details, { panel, signal, others: otherComputers(signal), refreshLimits: () => reloadLimits?.() });
        }
        message("managementStatus", "");
        await readUsage(refresh);
      },
      clear() {
        usageSession?.abort();
        readUsage = null;
        this.details.replaceChildren();
      },
    },
    mcp: {
      details: get("mcpDetails"),
      requires: ["getHostSettings", "setHostSettings", "tools.agentMcpServers", "provider.mcpSignIn.start"],
      hint: t("A change reaches an agent with its next session.", "Zmiana dotrze do agenta w jego następnej sesji."),
      read: readMcp,
      clear() {
        mcpSession?.abort();
        mcpSession = mcpView = null;
        get("mcpDetails").replaceChildren();
      },
    },
    storage: {
      details: get("storageDetails"),
      requires: ["getHostSettings", "setHostSettings"],
      read: readStorage,
      clear() {
        storageSession?.abort();
        storageSession = storageView = null;
        get("storageDetails").replaceChildren();
      },
    },
  };

  function closeManagement() {
    const previous = panel;
    panel = null;
    previous?.close();
    if (page) {
      page.details.hidden = true;
      page.clear();
    }
    refreshManagement.disabled = false;
  }

  function renderManagement() {
    const section = Object.keys(managedPages).find(id => id === shown);
    // The page's search reads closed sections too, so none of them keeps computer names.
    if (!section) {
      if (page) closeManagement();
      page = managementKey = chipsKey = null;
      for (const id of ["managementHosts", "managementAccess", "managementRevoke"]) get(id).replaceChildren();
      message("managementHint", "");
      return;
    }
    const next = managedPages[section];
    if (page !== next) {
      next.details.before(get("managementHeader"));
      next.details.after(get("managementFooter"));
    }
    const hosts = pairFleet?.hosts.filter(h => h.services.some(s => s === "host" || s === "tet")) ?? [];
    const requested = Hosts.allHosts().find(h => h.environmentId === requestedComputer);
    if (requested?.routeId && pairFleet) selectedComputer = hostRoute(requested)?.host ?? "";
    if ((!signedIn() || pairFleet) && !hosts.some(h => h.id === selectedComputer)) selectedComputer = "";
    const route = sync.services.find(r => r.service === "manage" && r.device === pairFleet?.recipient &&
      r.host === selectedComputer && !r.pending);
    const online = sync.devices.find(d => d.id === selectedComputer)?.online;
    const available = !Hosts.managed && Hosts.host.enabled && Hosts.host.ready;
    const locked = signedIn() && !pairFleet;
    const chips = JSON.stringify([selectedComputer, hosts]);
    if (chipsKey !== chips) {
      chipsKey = chips;
      const local = { id: "", name: t("This computer", "Ten komputer") };
      get("managementHosts").replaceChildren(...[local, ...hosts].map(({ id, name }) => {
        const chip = button(name, () => { requestedComputer = null; selectedComputer = id; renderManagement(); });
        chip.className = "chip";
        chip.setAttribute("aria-pressed", String(selectedComputer === id));
        return chip;
      }));
    }
    const key = JSON.stringify([section, Hosts.managed, selectedComputer, route?.id, locked, selectedComputer ? online : available,
      selectedComputer && (offline() || sync.routeError), requestedComputer,
      section === "usage" && [available, sync.services.filter(r => r.service === "manage").map(r => [r.id, r.pending])]]);
    if (managementKey === key) return;
    managementKey = key;
    closeManagement();
    page = next;
    message("managementStatus", "");
    const access = get("managementAccess");
    access.replaceChildren();
    get("managementRevoke").replaceChildren();
    get("managementSetup").hidden = !!selectedComputer || available || Hosts.managed;
    get("managementFooter").hidden = true;
    if (locked) {
      access.append(button(t("Unlock Fleet", "Odblokuj Flotę"), () => {
        show("fleet");
        get("passphrase").focus();
      }));
      access.append(element("small", t("Unlock Fleet to manage other computers.",
        "Odblokuj Flotę, żeby zarządzać innymi komputerami.")));
    }
    if (locked && selectedComputer) return message("managementHint", "");
    if (!selectedComputer && requestedComputer && requestedComputer !== Hosts.host.environmentId) {
      message("managementHint", t("Select a computer in Fleet.",
        "Wybierz komputer we Flocie."));
      return;
    }
    if (!selectedComputer && !available) {
      message("managementHint", Hosts.managed ? t("Settings are managed externally.", "Ustawieniami zarządza administrator.") :
        t("Start local AI to manage this computer.", "Uruchom lokalne AI, żeby zarządzać tym komputerem."));
      return;
    }
    if (selectedComputer && Hosts.managed) {
      message("managementHint", t("Switch to Connect hosts to manage this computer.",
        "Przełącz się na hosty Connect, żeby zarządzać tym komputerem."));
      access.append(button(t("This computer & Sync", "Ten komputer i Sync"), () => show("computer")));
      return;
    }
    if (selectedComputer && !route) {
      message("managementHint", t("Management lets this browser read usage, change settings, install providers and run MCP servers on this computer.",
        "Ta przeglądarka będzie mogła odczytywać zużycie, zmieniać ustawienia, instalować dostawców i uruchamiać serwery MCP na tym komputerze."));
      const host = selectedComputer, fleet = pairFleet;
      const grant = button(t("Allow management", "Zezwól na zarządzanie"), () => run(() => {
        if (sync.fleet !== fleet || selectedComputer !== host) return;
        return sync.allowFleet({ recipient: fleet.recipient, manage: host });
      }));
      grant.className = "primary";
      grant.disabled = offline();
      access.append(grant);
      return;
    }
    message("managementHint", page.hint ?? "");
    get("managementFooter").hidden = false;
    if (route) {
      const revoke = button(t("Revoke management access", "Cofnij dostęp do zarządzania"), () => run(() => sync.revoke(route.id)));
      revoke.className = "plain";
      get("managementRevoke").append(revoke, element("small", managementRevocationHint()));
    }
    if (route && (online === false || offline())) {
      message("managementStatus", t("Host offline. Start Nostreka AI on this host and check again.",
        "Host jest offline. Uruchom na nim Nostreka AI i sprawdź ponownie."));
      return;
    }
    if (route && sync.routeError) return managementUnavailable();
    const current = panel = Hosts.providerPanel(route?.id, state => {
      if (panel === current) page.notify?.(state);
    }, () => {
      if (panel === current) managementUnavailable();
    });
    refreshManagement.disabled = true;
    message("managementStatus", t("Checking…", "Sprawdzam…"));
    // Old workers reject unknown methods but keep the channel usable for Providers.
    current.request("capabilities").catch(() => null).then(capabilities => {
      if (panel !== current) return;
      refreshManagement.disabled = false;
      const methods = capabilities?.methods ?? [];
      if (!(page.requires ?? ["getHostSettings"]).every(method => methods.includes(method))) {
        message("managementHint", t("Update Nostreka AI on this computer to use the new settings.",
          "Zaktualizuj Nostreka AI na tym komputerze, żeby korzystać z nowych ustawień."));
        if (page !== managedPages.providers) {
          closeManagement();
          message("managementStatus", "");
          return;
        }
      }
      page.details.hidden = false;
      page.read(false, current, capabilities);
    });
  }

  function managementUnavailable() {
    closeManagement();
    message("managementStatus", t("Can’t reach this computer’s settings. Check the connection, update Nostreka AI on this host and try again. Shared hosts require the environment owner.",
      "Brak dostępu do ustawień komputera. Sprawdź połączenie, zaktualizuj Nostreka AI na tym hoście i spróbuj ponownie. Na wspólnym hoście wymagany jest dostęp właściciela środowiska."), true);
  }

  const providerTools = get("providerTools");
  const providerDialog = get("providerDialog");
  const autoUpdate = get("autoUpdateProviders");
  let setup, progressTimer;
  const updating = row => ["queued", "running"].includes(row.updateState?.status);
  const installing = state => ["downloading", "extracting", "verifying"].includes(state?.phase);

  autoUpdate.addEventListener("change", async () => {
    const current = panel, checked = autoUpdate.checked;
    const saved = await providerAction("setHostSettings", { autoUpdateProviders: checked }, false);
    if (panel === current && !saved) autoUpdate.checked = !checked;
  });

  async function readProviders(refresh, current = panel, capabilities, background = false) {
    if (capabilities?.methods.includes("createProviderInstance")) {
      setup = { pending: new Map(), errors: new Map(), items: new Map() };
    }
    if (background && reading) {
      setup.refreshPending = true;
      return;
    }
    const readId = ++latestReadId;
    if (progressTimer) clearTimeout(progressTimer);
    if (!background) {
      reading = true;
      configureActions(true);
      message("managementStatus", t("Checking…", "Sprawdzam…"));
    }
    try {
      if (capabilities?.methods.includes("getUsageLimits") && capabilities.methods.includes("setProviderUsageAccess")) {
        const { accessSwitch, windowName } = await import("./usage.js");
        if (panel !== current || readId !== latestReadId) return;
        providerUsage = { accessSwitch, windowName };
      }
      const [rows, settings] = await Promise.all([
        current.request("listProviders", { refresh }),
        setup && !background && current.request("getHostSettings"),
      ]);
      if (panel !== current || readId !== latestReadId) return;
      if (providerUsage && !background) {
        const snapshot = await current.request("getUsageLimits").catch(() => null);
        if (panel !== current || readId !== latestReadId) return;
        providerUsage.snapshot = snapshot;
      }
      if (setup) await Promise.all(rows.map(async row => {
        if (row.enabled && !row.installed && row.setup?.canInstall && !row.applicationOnly) {
          row.install = await current.request("provider.install.status", { instanceId: row.instanceId }).catch(() => null);
        }
      }));
      if (panel !== current || readId !== latestReadId) return;
      if (settings) {
        autoUpdate.checked = settings.autoUpdateProviders;
        providerTools.hidden = false;
      }
      if (setup) {
        setup.rows = rows;
        if (rows.some(row => updating(row) || installing(row.install))) {
          progressTimer = setTimeout(() => readProviders(false, current, null, true), 2000);
        }
      }
      if (auth) {
        if (setup) setup.refreshPending = true;
        return;
      }
      if (background) {
        // Preserve focus and open account menus on other rows while a CLI changes.
        for (const row of rows) {
          const old = setup.items.get(row.instanceId);
          if (old && old.state !== maintenanceState(row)) old.item.replaceWith(providerItem(row));
        }
      } else {
        setup?.items.clear();
        providerList.replaceChildren(...rows.map(providerItem));
        message("managementStatus", !rows.length ? t("No providers configured.", "Brak skonfigurowanych dostawców.")
          : refresh ? t("Status updated.", "Status odświeżony.") : "");
      }
    } catch {
      if (panel !== current || auth || readId !== latestReadId) return;
      if (background) {
        message("managementStatus", t("Couldn’t read progress. Check again.", "Nie udało się odczytać postępu. Sprawdź ponownie."), true);
      } else managementUnavailable();
    } finally {
      if (panel === current && readId === latestReadId && !background) {
        reading = false;
        configureActions();
        resumeProgress();
      }
    }
  }

  function resumeProgress() {
    if (setup?.refreshPending && !reading && !auth) {
      setup.refreshPending = false;
      readProviders(false, panel, null, true);
    }
  }

  function maintenanceState(row) {
    return JSON.stringify([row.updateState, row.install, row.installed, row.version, row.versionAdvisory,
      setup.pending.get(row.driver), setup.errors.get(row.instanceId)]);
  }

  async function maintain(row, method, input) {
    const { instanceId, driver } = row;
    const current = panel;
    if (setup.pending.has(driver)) return;
    const update = method === "server.updateProvider";
    setup.pending.set(driver, update ? "update" : "install");
    setup.errors.delete(instanceId);
    for (const peer of setup.rows.filter(r => r.driver === driver && !r.applicationOnly)) {
      setup.items.get(peer.instanceId)?.item.replaceWith(providerItem(peer));
    }
    try {
      await current.request(method, input);
    } catch {
      if (current !== panel) return;
      setup.errors.set(instanceId, update
        ? t("Update failed. Check the connection and permissions on this computer, then retry.",
          "Aktualizacja nie powiodła się. Sprawdź połączenie i uprawnienia na tym komputerze, potem spróbuj ponownie.")
        : t("Couldn’t change the installation. Check the connection and try again.",
          "Nie udało się zmienić instalacji. Sprawdź połączenie i spróbuj ponownie."));
    }
    if (current !== panel) return;
    setup.pending.delete(driver);
    await readProviders(false, current, null, true);
  }

  function maintenance(row, item, actions) {
    const { instanceId, driver, updateState, install, versionAdvisory: advisory } = row;
    const pending = setup.pending.get(driver);
    const running = updating(row) || pending === "update";
    const active = installing(install);
    const failed = install?.phase === "failed" || updateState?.status === "failed";
    if (running || active || pending) {
      const progress = element("div");
      progress.className = "provider-progress";
      progress.setAttribute("role", "status");
      const label = running ? updateState?.status === "queued" ? t("Queued", "W kolejce") : t("Updating…", "Aktualizuję…")
        : install?.phase === "verifying" ? t("Verifying…", "Sprawdzam…")
        : install?.phase === "extracting" ? t("Extracting…", "Rozpakowuję…") : t("Installing…", "Instaluję…");
      const bar = element("progress");
      bar.setAttribute("aria-label", label);
      if (active && install.totalBytes) {
        bar.max = install.totalBytes;
        bar.value = install.downloadedBytes;
      }
      progress.append(bar, element("small", label));
      if (active && !pending && !running) progress.append(button(t("Cancel", "Anuluj"), () =>
        maintain(row, "provider.install.cancel", { instanceId, operationId: install.operationId })));
      item.append(progress);
      return;
    }
    if (failed || setup.errors.has(instanceId)) {
      const detail = install?.phase === "failed" ? install.message : updateState?.status === "failed" && updateState.message;
      const reason = element("small", detail || setup.errors.get(instanceId) ||
        t("Setup failed. Try again.", "Konfiguracja nie powiodła się. Spróbuj ponownie."));
      reason.className = "error provider-failure";
      item.append(reason);
    }
    if (!row.installed && row.setup?.canInstall) {
      actions.append(button(t("Install", "Zainstaluj"), () => maintain(row, "provider.install.start", { instanceId })));
    } else if (row.installed && advisory?.status === "behind_latest" && advisory.canUpdate) {
      actions.append(button([t("Update", "Aktualizuj"), advisory.latestVersion].filter(Boolean).join(" "), () =>
        maintain(row, "server.updateProvider", { provider: driver, instanceId })));
    } else if (!row.installed || advisory?.status === "behind_latest") {
      const url = URL.parse(row.setup?.documentationUrl);
      if (url?.protocol === "https:") actions.append(button(t("Setup guide", "Instrukcja"), () => Nostreka.openProviderSignIn(win(), url.href)));
      const hint = element("small", row.installed
        ? t("Update the CLI on this computer, then check again.", "Zaktualizuj CLI na tym komputerze i sprawdź ponownie.")
        : t("Install the provider’s CLI on this computer, add it to PATH and check again.",
          "Zainstaluj CLI dostawcy na tym komputerze, dodaj je do PATH i sprawdź ponownie."));
      hint.className = "provider-hint";
      item.append(hint);
    }
  }

  function providerForm(title, submitLabel, action) {
    const current = panel;
    const form = element("form");
    const fields = element("div");
    const notice = element("p");
    notice.setAttribute("role", "status");
    const controls = element("div");
    controls.className = "actions";
    const submit = element("button", submitLabel);
    submit.className = "primary";
    controls.append(button(t("Cancel", "Anuluj"), () => providerDialog.close()), submit);
    form.append(element("h2", title), fields, notice, controls);
    providerDialog.setAttribute("aria-label", title);
    providerDialog.replaceChildren(form);
    providerDialog.showModal();
    const active = () => current === panel && providerDialog.open && providerDialog.contains(form);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (!active() || submit.disabled) return;
      form.inert = true;
      notice.className = "";
      notice.textContent = t("Working…", "Proszę czekać…");
      try {
        await action(current, active);
      } catch {
        if (!active()) return;
        notice.className = "error";
        notice.textContent = t("Couldn’t finish. Check the name and connection, then try again.",
          "Nie udało się dokończyć. Sprawdź nazwę i połączenie, potem spróbuj ponownie.");
      } finally { form.inert = false; }
    });
    return { fields, notice, submit, active };
  }

  async function addProvider(current, active, input) {
    const { instanceId } = await current.request("createProviderInstance", input);
    if (!active()) return;
    providerDialog.close();
    await readProviders(true);
    if (panel !== current) return;
    // A settings write can return before the engine publishes its new instance.
    for (let retry = 0; retry < 4 && !setup.items.has(instanceId); retry++) {
      await new Promise(resolve => setTimeout(resolve, 250 * (retry + 1)));
      if (panel !== current || auth || providerDialog.open) return;
      await readProviders(false);
      if (panel !== current) return;
    }
    const entry = setup.items.get(instanceId);
    if (!entry) return message("managementStatus", t("Account added. Check again to sign in.",
      "Konto dodane. Sprawdź ponownie, żeby się zalogować."));
    entry.item.scrollIntoView({ block: "nearest" });
    if (entry.login) await entry.login();
  }

  function accountEditor(row) {
    const name = element("input");
    name.required = true;
    name.maxLength = 128;
    name.pattern = ".*\\S.*";
    name.value = row?.displayName ?? "";
    const driver = element("select");
    const { fields, submit } = providerForm(row ? t("Rename account", "Zmień nazwę konta") : t("Add account", "Dodaj konto"),
      row ? t("Save", "Zapisz") : t("Add and sign in", "Dodaj i zaloguj się"), async (current, active) => {
        const displayName = name.value.trim();
        if (!row) return addProvider(current, active, { driver: driver.value, displayName });
        await current.request("renameProviderInstance", { instanceId: row.instanceId, displayName });
        if (!active()) return;
        providerDialog.close();
        await readProviders(false);
      });
    if (!row) {
      const label = element("label", t("Provider", "Dostawca"));
      for (const [id, title] of [["codex", "Codex"], ["claudeAgent", "Claude Code"]]) {
        if (setup.rows.some(r => r.driver === id && !r.applicationOnly && r.availability !== "unavailable")) {
          driver.append(option(title, id));
        }
      }
      label.append(driver);
      fields.append(label);
      if (!driver.childElementCount) {
        fields.append(element("p", t("Set up Codex or Claude Code first.", "Najpierw skonfiguruj Codex lub Claude Code.")));
        submit.disabled = true;
      }
    }
    const label = element("label", t("Account name", "Nazwa konta"));
    label.append(name);
    fields.append(label);
    name.focus();
  }

  async function removeAccount({ instanceId, displayName }) {
    const current = panel;
    const { fields, submit, active } = providerForm(t(`Remove ${displayName}?`, `Usunąć konto ${displayName}?`),
      t("Remove account", "Usuń konto"), async () => {
        await current.request("removeProviderInstance", { instanceId });
        if (!active()) return;
        providerDialog.close();
        await readProviders(false);
      });
    submit.className = "danger";
    submit.disabled = true;
    fields.append(element("p", t("Checking threads…", "Sprawdzam wątki…")));
    try {
      const threads = await current.request("listProviderThreads", { instanceId });
      if (!active()) return;
      fields.replaceChildren(element("p", threads.length
        ? t("These threads will need a different account. Their history stays on this computer.",
          "Te wątki będą wymagać innego konta. Ich historia zostanie na tym komputerze.")
        : t("No threads currently use this account.", "Żaden wątek nie korzysta teraz z tego konta.")));
      const list = element("ul");
      for (const thread of threads) list.append(element("li", thread.title || thread.threadId));
      fields.append(list);
      submit.disabled = false;
    } catch {
      fields.replaceChildren(element("p", t("Couldn’t check threads. Try again.", "Nie udało się sprawdzić wątków. Spróbuj ponownie.")));
    }
  }

  function registrySearch() {
    const query = element("input");
    query.type = "search";
    query.maxLength = 120;
    const list = element("ul");
    const { fields, notice, submit } = providerForm(t("Add another agent", "Dodaj innego agenta"), t("Search", "Szukaj"),
      async (current, active) => {
        list.replaceChildren();
        const { agents } = await current.request("server.searchAcpRegistry", { query: query.value.trim(), limit: 30 });
        if (!active()) return;
        notice.textContent = agents.length ? "" : t("No matching agents.", "Brak pasujących agentów.");
        for (const agent of agents) {
          const item = element("li");
          const status = element("p");
          status.setAttribute("role", "status");
          item.append(element("strong", agent.name), element("small", `${agent.id} · ${agent.version} · ${agent.distribution}`),
            element("p", agent.description), button(t("Add", "Dodaj"), async () => {
              fields.inert = submit.disabled = true;
              status.className = "";
              status.textContent = t("Preparing agent…", "Przygotowuję agenta…");
              item.append(status);
              try {
                await current.request("server.prepareAcpRegistryAgent", { agentId: agent.id });
                if (active()) await addProvider(current, active, { driver: "acpRegistry", agentId: agent.id, displayName: agent.name.slice(0, 128).trim() });
              } catch {
                status.className = "error";
                status.textContent = t("Couldn’t add this agent. Check its installation requirements and retry.",
                  "Nie udało się dodać agenta. Sprawdź wymagania instalacji i spróbuj ponownie.");
              } finally { fields.inert = submit.disabled = false; }
            }));
          list.append(item);
        }
      });
    const label = element("label", t("Search the ACP registry", "Szukaj w rejestrze ACP"));
    label.append(query);
    fields.append(label, element("small", t("Only add agents you trust. They can run commands on this computer.",
      "Dodawaj tylko zaufanych agentów. Mogą uruchamiać polecenia na tym komputerze.")), list);
    query.focus();
  }
  get("addProviderAccount").addEventListener("click", () => accountEditor());
  get("addRegistryAgent").addEventListener("click", registrySearch);

  async function signIn(item, { instanceId, auth: { action } }) {
    if (setup && action) {
      const url = URL.parse(action.url);
      if (url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password &&
          window.confirm(t(`Open ${url.origin} to sign in?`, `Otworzyć ${url.origin}, żeby się zalogować?`))) {
        Nostreka.openProviderSignIn(win(), url.href);
        await providerAction("server.acceptAcpRegistryUrlAuth", { instanceId, elicitationId: action.elicitationId });
      }
      return;
    }
    const box = element("div");
    box.className = "auth";
    item.append(box);
    auth = { box, instanceId };
    configureActions();
    await providerAction("provider.auth.subscribe", { instanceId }, false);
    box.scrollIntoView?.({ block: "nearest" });
  }

  async function readMcp(refresh, current) {
    refreshManagement.disabled = true;
    message("managementStatus", t("Checking…", "Sprawdzam…"));
    try {
      if (!mcpView) {
        const { signal } = mcpSession = new AbortController();
        const { mcpServers } = await import("./mcp-servers.js");
        if (panel !== current) return;
        const { authorize } = ChromeUtils.importESModule("resource:///modules/NostrekaSignIn.sys.mjs");
        mcpView = mcpServers(get("mcpDetails"), { signal, openIntegrations: () => show("integrations"),
          call: (method, input) => current.request(method, input),
          authorize: (authorizationUrl, attempt) =>
            authorize(win(), () => ({ authorizationUrl }), attempt, Nostreka.openProviderSignIn, true) });
      }
      await mcpView.load();
      if (panel === current) message("managementStatus", refresh ? t("Status updated.", "Status odświeżony.") : "");
    } catch {
      if (panel === current) managementUnavailable();
    } finally {
      if (panel === current) refreshManagement.disabled = false;
    }
  }

  async function readStorage(refresh, current, capabilities) {
    refreshManagement.disabled = true;
    message("managementStatus", t("Checking…", "Sprawdzam…"));
    try {
      if (!storageView) {
        const { signal } = storageSession = new AbortController();
        const { threadsStorage } = await import("./threads-storage.js");
        if (panel !== current) return;
        storageView = threadsStorage(get("storageDetails"), { signal, methods: capabilities.methods,
          call: (method, input) => current.request(method, input) });
      }
      await storageView.load();
      if (panel === current) message("managementStatus", refresh ? t("Status updated.", "Status odświeżony.") : "");
    } catch {
      if (panel === current) managementUnavailable();
    } finally {
      if (panel === current) refreshManagement.disabled = false;
    }
  }

  refreshManagement.addEventListener("click", () => {
    if (panel) return page.read(true, panel);
    managementKey = null;
    renderManagement();
  });

  function providerItem(row) {
    const { instanceId, driver, displayName, origin, enabled, installed, status, availability } = row;
    const missingSdk = driver === "claudeAgent" && availability === "unavailable";
    const state = missingSdk ? "missingSdk" : !enabled || status === "disabled" ? "disabled" : !installed ? "missing"
      : row.auth.status === "unauthenticated" ? "login" : availability === "unavailable" ? "unavailable"
      : status === "ready" ? "ready" : status === "warning" ? "warning" : "error";
    const item = element("li");
    const name = element("div");
    name.className = "provider-name";
    name.append(element("strong", displayName));
    const version = row.installedVersion ?? row.versionAdvisory?.currentVersion ?? row.version;
    const kind = driver === "claudeAgent" ? "Claude Code" : driver === "codex" ? "Codex" : driver === "acpRegistry" ? "ACP" : null;
    const subtitle = [row.applicationOnly && t("Reserved for an app", "Zarezerwowane dla aplikacji"),
      instanceId !== driver && kind, version, origin].filter(Boolean).join(" · ");
    if (subtitle) name.append(element("small", subtitle));
    const badge = element("small", states[state]);
    badge.className = "badge " + (state === "ready" ? "online" : state === "error" ? "error" : "");
    const toggle = element("input");
    toggle.type = "checkbox";
    toggle.className = "toggle";
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-label", displayName);
    toggle.checked = enabled;
    toggle.addEventListener("change", async () => {
      toggle.disabled = true;
      if (!await providerAction("setProviderEnabled", { instanceId, enabled: toggle.checked })) toggle.checked = enabled;
      toggle.disabled = false;
    });
    const actions = element("div");
    actions.className = "actions";
    const more = element("details");
    const menu = element("div");
    menu.className = "actions";
    more.append(element("summary", t("Manage", "Zarządzaj")), menu);
    const entry = { item };
    const busy = setup && enabled && !row.applicationOnly && (updating(row) || installing(row.install) || setup.pending.has(driver));
    item.append(name);
    if (!busy) item.append(badge);
    if (setup) {
      entry.state = maintenanceState(row);
      setup.items.set(instanceId, entry);
      if (enabled && !row.applicationOnly && !missingSdk) maintenance(row, item, actions);
      if (!row.applicationOnly && instanceId !== driver) {
        menu.append(button(t("Rename", "Zmień nazwę"), () => accountEditor(row)),
          button(t("Remove account", "Usuń konto"), () => removeAccount(row)));
      }
    }
    if (!busy && enabled && !row.applicationOnly && (row.auth.canAuthenticate || (setup && row.auth.action))) {
      const again = row.auth.status === "authenticated";
      entry.login = () => signIn(item, row);
      if (!setup || installed || row.auth.action) {
        (again ? menu : actions).append(button(again ? t("Sign in again", "Zaloguj ponownie") : t("Sign in", "Zaloguj"), entry.login));
      }
    }
    if (enabled && !row.applicationOnly && row.auth.canLogout) menu.append(button(t("Sign out", "Wyloguj"), () =>
      providerAction("provider.auth.logout", { instanceId })));
    if (actions.childElementCount) item.append(actions);
    if (!busy && menu.childElementCount) item.append(more);
    if (missingSdk) {
      const hint = element("div");
      hint.className = "limits";
      hint.append(element("p", t("Claude Code needs its SDK. Run this command on the selected computer, then restart the host.",
        "Claude Code potrzebuje swojego SDK. Uruchom to polecenie na wybranym komputerze, a potem zrestartuj hosta.")),
        element("code", "~/.local/share/nostreka/ai/nostreka-ai claude-sdk"));
      item.append(hint);
    } else if (!row.applicationOnly && !busy) item.append(toggle);
    const usage = row.usageLimits;
    const snapshot = providerUsage?.snapshot;
    const permission = snapshot?.providers.find(p => p.instanceId === instanceId)?.usageAccess;
    const hub = snapshot?.sources.flatMap(s => s.accounts).filter(a => a.driver === driver) ?? [];
    if (usage || permission || hub.length && enabled) {
      const limits = element("div");
      limits.className = "limits";
      if (usage?.zeroSpendCap) limits.append(element("small", t("Monthly spending limit is $0.", "Miesięczny limit wydatków wynosi 0 USD.")));
      if (providerUsage && (usage?.needsUsageAccess || permission)) {
        limits.append(providerUsage.accessSwitch({ ...row, usageAccess: permission }, async input => {
          if (!await providerAction("setProviderUsageAccess", input)) throw new Error();
        }));
      }
      const fromHub = !usage?.windows.length && hub.length > 0;
      const readings = fromHub ? hub.map(a => a.usageLimits) : usage ? [usage] : [];
      const remaining = w => w.exhausted ? 0 : 100 - w.usedPercent;
      const windows = readings.flatMap(r => r.unavailable || Date.now() - Date.parse(r.checkedAt) > 15 * 60_000
        ? [] : r.windows.filter(w => !w.resetsAt || Date.parse(w.resetsAt) > Date.now()));
      if (!windows.length && !usage?.needsUsageAccess) {
        limits.append(element("small", !fromHub && usage?.unavailable?.reason === "unsupported"
          ? t("This provider doesn’t report usage limits.", "Ten dostawca nie udostępnia limitów zużycia.")
          : t("No current reading", "Brak aktualnego odczytu")));
      }
      windows.sort((a, b) => remaining(a) - remaining(b));
      for (const w of windows.slice(0, fromHub ? 1 : 2)) {
        const left = Math.round(remaining(w));
        const label = (fromHub ? t("Hub minimum · ", "Minimum w hubie · ") : "") + (providerUsage?.windowName(w) ?? w.label);
        const line = element("div");
        const bar = element("progress");
        bar.max = 100;
        bar.value = left;
        bar.setAttribute("aria-label", label);
        const reset = w.resetsAt && new Date(w.resetsAt).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
        line.append(element("small", label), bar, element("small", t(left + "% left", "Pozostało " + left + "%")));
        if (reset) line.append(element("small", t("Resets ", "Odnowienie ") + reset));
        limits.append(line);
      }
      const link = button(t("Limits & usage", "Limity i zużycie"), () => show("usage"));
      link.className = "plain";
      limits.append(link);
      item.append(limits);
    }
    return item;
  }

  function configureActions(saving = false) {
    saving ||= reading;
    refreshManagement.disabled = saving || !!auth;
    providerTools.inert = saving || !!auth;
    for (const control of providerList.querySelectorAll("button, input, select")) {
      control.disabled = saving || (!!auth && !auth.box.contains(control));
    }
  }

  async function providerAction(method, input, refresh = true) {
    const current = panel;
    configureActions(true);
    message("managementStatus", "");
    try {
      await current.request(method, input);
      if (current !== panel) return false;
      if (refresh) await readProviders(true);
      return true;
    } catch {
      if (current === panel) {
        if (method === "provider.auth.subscribe") endAuth();
        message("managementStatus", t("Couldn’t complete the action. Check the host and try again.",
          "Nie udało się wykonać tej czynności. Sprawdź host i spróbuj ponownie."), true);
      }
      return false;
    } finally { if (current === panel) configureActions(); }
  }

  function endAuth() {
    auth?.box.remove();
    auth = null;
    configureActions();
    resumeProgress();
  }

  // A PTY sends a screen transcript. Keep the latest text of each redrawn line.
  function terminalText(output) {
    const lines = [];
    let row = 0, col = 0;
    // Consume control strings and other escapes whole, bounding cursor jumps to Seszat's PTY size.
    const tokens = /(?:\x1b\[|\x9b)([0-?]*)[ -/]*([@-~])|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)|\x1b[ -/]*[0-~]|./gsu;
    for (const [char, params, command] of output.matchAll(tokens)) {
      if (command) {
        const [mode, x] = params.split(";").map(Number);
        const n = mode || 1;
        switch (command) {
          case "A": case "F": row = Math.max(0, row - n); break;
          case "B": case "E": row = Math.min(499, row + n); break;
          case "C": col = Math.min(499, col + n); break;
          case "D": col = Math.max(0, col - n); break;
          case "G": col = Math.min(499, n - 1); break;
          case "H": case "f": row = Math.min(499, n - 1); col = Math.min(499, (x || 1) - 1); break;
          case "K":
            if (mode === 0) lines[row]?.splice(col);
            if (mode === 1) lines[row]?.fill(" ", 0, col + 1);
            if (mode === 2) lines[row] = [];
            break;
          case "J":
            if (mode === 0) { lines[row]?.splice(col); lines.splice(row + 1); }
            if (mode === 2 || mode === 3) lines.length = 0;
            break;
          case "h":
            if (params === "?1049") { lines.length = 0; row = col = 0; }
            break;
        }
        if (command === "E" || command === "F") col = 0;
      } else if (char === "\r") col = 0;
      else if (char === "\n") row++;
      else if (char === "\b") col = Math.max(0, col - 1);
      else if (char === "\t") col += 8 - col % 8;
      else if (!/^[\x00-\x1f\x7f-\x9f]/.test(char)) {
        const line = lines[row] ??= [];
        while (line.length < col) line.push(" ");
        line[col++] = char;
      }
    }
    return lines.map(line => line.join("").trimEnd()).join("\n").replace(/\n+$/, "");
  }

  function renderAuth(state) {
    const { box, instanceId } = auth;
    const { phase, interaction, flowId, methods = [] } = state;
    const finished = ["succeeded", "failed", "cancelled"].includes(phase);
    if ((auth.started && finished) || (phase === "failed" && !flowId && !methods.length)) {
      endAuth();
      if (phase === "failed") message("managementStatus", t("Sign-in failed. Try again.", "Logowanie nie powiodło się. Spróbuj ponownie."), true);
      else readProviders(true);
      return;
    }
    const actions = element("div");
    actions.className = "actions";
    const call = (action, data = {}) => providerAction("provider.auth." + action, { instanceId, flowId, ...data }, false);
    const respond = response => call("respond", { interactionId: interaction.id, response });
    const cancel = button(t("Cancel", "Anuluj"), async () => {
      if (!flowId || finished) return endAuth();
      if (!await call("cancel") && auth?.box === box) endAuth();
    });
    if (!auth.started && (!flowId || finished)) {
      box.replaceChildren();
      if (["starting", "waiting", "verifying"].includes(phase)) {
        box.append(element("p", t("Sign-in is in progress in another session.", "Logowanie trwa w innej sesji.")));
        actions.append(cancel);
      } else {
        const method = element("select");
        method.setAttribute("aria-label", t("Sign-in method", "Metoda logowania"));
        for (const { name, id } of methods) method.append(option(name, id));
        if (methods.length) actions.append(method);
        actions.append(button(t("Continue", "Kontynuuj"), async () => {
          const selected = auth;
          selected.started = true;
          if (!await call("start", { methodId: method.value || undefined })) selected.started = false;
        }), cancel);
      }
      box.append(actions);
      return;
    }
    const terminal = interaction?.type === "terminal";
    const signature = JSON.stringify([flowId, terminal ? ["terminal", interaction.id] :
      interaction ?? [phase, state.authorizationUrl]]);
    if (auth.signature === signature) {
      if (terminal) {
        auth.output.textContent = terminalText(interaction.output);
        auth.output.scrollTop = auth.output.scrollHeight;
      }
      return;
    }
    auth.signature = signature;
    box.replaceChildren();
    function field(label, secret = true) {
      const input = element("input");
      input.type = secret ? "password" : "text";
      input.autocomplete = "off";
      input.spellcheck = false;
      const title = element("label", label);
      title.append(input);
      box.append(title);
      return input;
    }
    function submit(label, inputs, action) {
      const send = button(label, () => {
        action();
        for (const input of inputs) input.value = "";
      });
      for (const input of inputs) input.addEventListener("keydown", event => {
        if (event.key === "Enter" && !event.isComposing) send.click();
      });
      actions.append(send);
    }
    const address = interaction?.url ?? state.authorizationUrl;
    if (address) {
      const consent = interaction?.requiresConsent;
      const open = button(consent ? t("Allow and open in browser", "Zezwól i otwórz w przeglądarce") :
        t("Open in browser", "Otwórz w przeglądarce"), () => {
        Nostreka.openProviderSignIn(win(), address);
        if (consent) respond({ type: "browser", action: "accept" });
      });
      const origin = URL.parse(address)?.origin;
      if (origin) box.append(element("p", origin), open);
      if (consent) actions.append(button(t("Decline", "Odmów"), () => respond({ type: "browser", action: "decline" })));
    }
    if (interaction?.type === "browser" && interaction.acceptsCallback) {
      const input = field(interaction.callbackKind === "code"
        ? t("Paste the sign-in code", "Wklej kod logowania")
        : t("Paste the redirect URL", "Wklej adres przekierowania"));
      submit(t("Finish sign-in", "Dokończ logowanie"), [input], () => call("complete", { callbackUrl: input.value.trim() }));
    } else if (interaction?.type === "deviceCode") {
      const code = element("code", interaction.userCode);
      box.append(code);
      actions.append(button(t("Copy code", "Kopiuj kod"), () =>
        Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper).copyString(code.textContent)));
    } else if (interaction?.type === "credentials") {
      const inputs = interaction.fields.map(f => field(f.label, f.secret));
      submit(t("Sign in", "Zaloguj"), inputs, () => respond({ type: "credentials",
        values: Object.fromEntries(interaction.fields.map((f, index) => [f.name, inputs[index].value])) }));
    } else if (terminal) {
      const send = data => respond({ type: "terminal", data });
      const keys = { Enter: "\r", Backspace: "\x7f", Escape: "\x1b",
        ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D" };
      const output = auth.output = element("pre", terminalText(interaction.output));
      output.tabIndex = 0;
      output.setAttribute("aria-label", t("Terminal. Type here to send individual keys.",
        "Terminal. Pisz tutaj, żeby wysyłać pojedyncze klawisze."));
      output.addEventListener("keydown", event => {
        if (event.isComposing || event.altKey || event.metaKey || event.key === "Tab") return;
        const key = event.key;
        const data = event.ctrlKey ? (key.toLowerCase() === "c" ? "\x03" : null)
          : Object.hasOwn(keys, key) ? keys[key] : [...key].length === 1 ? key : null;
        if (!data) return;
        event.preventDefault();
        send(data);
      });
      box.append(output);
      output.scrollTop = output.scrollHeight;
      const input = field(t("Terminal input", "Dane dla terminala"));
      submit(t("Send", "Wyślij"), [input], () => send(input.value + "\r"));
      for (const [label, data] of [["Enter", keys.Enter], ["↑", keys.ArrowUp], ["↓", keys.ArrowDown],
        ["Tab", "\t"], ["Esc", keys.Escape], ["Ctrl+C", "\x03"]]) {
        actions.append(button(label, () => send(data)));
      }
    } else if (!address) {
      box.append(element("p", phase === "verifying" ? t("Verifying…", "Weryfikuję…") :
        t("Waiting for sign-in…", "Czekam na logowanie…")));
    }
    actions.append(cancel);
    box.append(actions);
  }

  function renderLocalHost() {
    get("local").hidden = Hosts.managed;
    get("setupLocal").hidden = Hosts.managed || Hosts.host.enabled;
    void renderLimits();
    renderManagement();
    if (Hosts.managed) return;
    const { enabled, ready } = Hosts.host;
    const loopback = Hosts.allHosts().some(owner => owner.loopback && owner.ready);
    const pair = sync.canSetupFleet && sync.localPair;
    get("install").hidden = Hosts.localAvailable;
    message("install", Hosts.localUpgradeRequired || !Hosts.canInstallLocalHost
      ? t("Open installation instructions", "Otwórz instrukcję instalacji")
      : t("Install and enable Nostreka AI", "Zainstaluj i włącz Nostreka AI"));
    message("localUpdate", Hosts.localAvailable && Hosts.localUpdateState
      ? t("Nostreka AI update verified. It will take effect on the next restart.",
        "Aktualizacja Nostreka AI została zweryfikowana. Zacznie działać po ponownym uruchomieniu.") : "");
    get("enableLocal").hidden = !Hosts.localAvailable || enabled || loopback;
    get("disableLocal").hidden = !enabled;
    get("localProviders").hidden = !enabled || !ready;
    get("addLocal").hidden = !enabled || !ready || sync.canSetupFleet;
    get("linkHost").hidden = !enabled || !ready || !signedIn() || !sync.canSetupFleet || !!pair;
    get("localPair").hidden = !pair;
    message("localId", pair?.id || "");
    message("localPhrase", pair?.phrase || "");
    if (get("linkHost").hidden) get("localName").value = "";
    else if (!get("localName").value && sync.name && get("localName") !== document.activeElement) {
      get("localName").value = sync.name;
    }
    message("localHint", Hosts.localUpgradeRequired
      ? t("Update the local Nostreka AI host once from the terminal. Open the instructions to continue.", "Zaktualizuj lokalny host Nostreka AI z terminala. Otwórz instrukcję, żeby przejść przez tę jednorazową zmianę.")
      : !Hosts.localAvailable ? ""
      : loopback ? t("Connected directly on this computer.", "Połączono bezpośrednio na tym komputerze.")
      : !enabled ? t("Enable Nostreka AI to run conversations and agents here.", "Włącz Nostreka AI, żeby prowadzić tu rozmowy i uruchamiać agentów.")
      : !ready ? t("Waiting for the local host. Check its status below.", "Czekam na połączenie. Sprawdź stan poniżej.")
      : t("Running on this computer.", "Działa na tym komputerze."));
  }
  async function refreshLocal() {
    await Hosts.refreshLocalHost();
    if (!controller.signal.aborted) renderLocalHost();
  }
  get("install").addEventListener("click", () => {
    if (Hosts.localUpgradeRequired || !Hosts.canInstallLocalHost) return openTab("install");
    run(() => Hosts.installLocalHost(), t("Installing Nostreka AI…", "Instaluję Nostreka AI…"), e => e.needsLibatomic
      ? t("Nostreka AI needs the system library libatomic.so.1. Install libatomic1 (Debian, Ubuntu) or libatomic (Fedora) and try again.",
        "Nostreka AI potrzebuje biblioteki systemowej libatomic.so.1. Zainstaluj pakiet libatomic1 (Debian, Ubuntu) albo libatomic (Fedora) i spróbuj ponownie.")
      : t("Couldn’t download or install Nostreka AI. Check your connection and try again.",
        "Nie udało się pobrać lub zainstalować Nostreka AI. Sprawdź połączenie i spróbuj ponownie."));
  });
  get("enableLocal").addEventListener("click", () => Hosts.enableLocalHost());
  get("disableLocal").addEventListener("click", () => run(() => Hosts.disableLocalHost()));
  get("link").addEventListener("click", () => {
    const name = get("localName").value.trim();
    if (!name) return get("localName").focus();
    const hostOnly = get("hostOnly").checked;
    run(async () => {
      await sync.startLocalPair(name, hostOnly);
      if (sync.localPair) openTab("localPair");
    }, t("Starting host pairing…", "Rozpoczynam parowanie hosta…"), t("Couldn’t start pairing. Check that the host is online and isn’t already linked.", "Nie udało się rozpocząć parowania. Sprawdź, czy host jest online i nie został już połączony."));
  });
  get("openLocal").addEventListener("click", () => {
    if (sync.localPair) openTab("localPair");
  });
  get("cancelLocal").addEventListener("click", () => run(() => sync.cancelLocalPair()));

  let homesKey;
  function renderHomes() {
    const homes = !pairFleet?.roles?.proposal && !Hosts.managed && signedIn() && !sync.hasHomePin
      ? sync.services.filter(r => r.device === sync.identity.id && r.service === "tet" && !r.pending &&
          fleetHost(r.host)?.services.includes("tet")) : [];
    get("homeChoice").hidden = !homes.length;

    const key = JSON.stringify([homes, sync.tetRouteId, homes.map(r => deviceName(r.host))]);
    if (key !== homesKey) {
      homesKey = key;
      const pick = get("home");
      pick.replaceChildren(option(t("Choose a Tet home…", "Wybierz dom Teta…"), ""), ...homes.map(r => option(deviceName(r.host, true), r.id)));
      pick.value = sync.tetRouteId || "";
    }
    get("chooseHome").disabled = !get("home").value || get("home").value === sync.tetRouteId;
  }
  get("home").addEventListener("change", renderHomes);
  get("chooseHome").addEventListener("click", () => {
    const id = get("home").value;
    run(() => sync.chooseHome(id));
  });

  function hostRoute(owner) {
    if (!owner?.routeId || !pairFleet) return;
    const route = sync.services.find(r => r.id === owner.routeId && !r.pending &&
      r.device === sync.identity?.id && r.service === "host");
    if (fleetHost(route?.host)?.services.includes("host")) return route;
  }

  function hostLabel(owner) {
    if (owner === Hosts.host) return t("This computer", "Ten komputer");
    return fleetHost(hostRoute(owner)?.host)?.name || owner.name;
  }

  function renderServers() {
    const list = get("servers");
    list.replaceChildren();
    for (const owner of Hosts.allHosts()) {
      if (owner.routeId && !hostRoute(owner)) continue;
      const row = element("li");
      const block = element("div");
      const label = element("label");
      const radio = element("input");
      radio.type = "radio";
      radio.name = "defaultHost";
      radio.checked = owner === Hosts.defaultHost();
      radio.addEventListener("change", () => Hosts.selectHost(owner));
      label.append(radio, element("bdi", hostLabel(owner)));
      const description = owner.setup ? t("This host is already connected remotely.", "Ten host jest już połączony zdalnie.") : (owner.denied
        ? (Hosts.managed || owner.account || owner.routeId ? t("Access denied", "Brak dostępu") : t("Pair again", "Sparuj ponownie"))
        : owner.ready ? "Online" : "Offline");
      const source = owner.routeId ? " · Connect" : owner !== Hosts.host ? " · " + owner.origin : "";
      block.append(label, element("p", description + source));
      if (owner !== Hosts.host && owner.ready && radio.checked && owner.projects.size > 1) {
        const pick = element("select");
        const project = element("label", t("Project", "Projekt"));
        const current = Hosts.projectFor(owner);
        if (!current) pick.append(option(t("Choose a project…", "Wybierz projekt…"), ""));
        for (const p of owner.projects.values()) {
          if (p.archivedAt) continue;
          const item = option(p.title, p.id);
          item.selected = p.id === current?.id;
          pick.append(item);
        }
        pick.addEventListener("change", () => Hosts.selectHost(owner, pick.value));
        project.append(pick);
        block.append(project);
      }
      row.append(block);
      if (owner.setup || (!owner.ready && !owner.routeId && !owner.denied && !Hosts.managed)) {
        row.append(button(t("Check again", "Sprawdź ponownie"), () => run(() => Hosts.connect(owner))));
      }
      if (!Hosts.managed && owner !== Hosts.host && !owner.routeId) {
        row.append(button(t("Forget", "Zapomnij"), () => {
          if (window.confirm(t(`Forget ${owner.name} on this computer? Its conversations and running agents stay on that host.`,
            `Zapomnieć ${owner.name} na tym komputerze? Rozmowy i uruchomieni agenci pozostaną na hoście.`))) {
            run(() => Hosts.removeHost(owner), t("Removing host…", "Usuwam host…"), t("Couldn’t remove the saved host.", "Nie udało się usunąć zapisanego hosta."));
          }
        }));
      }
      list.append(row);
    }
    get("direct").hidden = Hosts.managed;
    get("destinations").hidden = !list.childElementCount && Hosts.managed;
  }

  get("direct").addEventListener("toggle", () => {
    get("credential").value = "";
    if (get("direct").open) get("endpoint").focus();
  });
  get("cancelHost").addEventListener("click", () => {
    get("credential").value = "";
    get("direct").open = false;
  });
  get("pairNow").addEventListener("click", () => {
    const key = get("credential").value.trim();
    get("credential").value = "";
    const address = get("endpoint").value.trim();
    if (!key || !address) return message("status", t("Enter the HTTPS address and pairing key.", "Wpisz adres HTTPS i klucz parowania."), true);
    run(async () => {
      try {
        await Hosts.addHost(address, get("hostName").value, key);
        get("direct").open = false;
        get("endpoint").value = get("hostName").value = "";
      } catch (e) {
        error = e.status === 401 || e.status === 403 ? t("The host declined this key. Request a new one.", "Host odrzucił ten klucz. Poproś o nowy.")
          : t("Couldn’t connect. Check the HTTPS address, key and host permissions.", "Nie udało się połączyć. Sprawdź adres HTTPS, klucz i uprawnienia hosta.");
      }
    }, t("Checking host…", "Sprawdzam host…"));
  });
  get("credential").addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      get("pairNow").click();
    }
  });

  const levelNames = {
    routine: t("Routine", "Rutynowe"), standard: t("Standard", "Standardowe"),
    complex: t("Complex", "Złożone"), all_in: t("All in", "Maksymalne"),
  };
  const efforts = {
    minimal: t("Minimal", "minimalny"), low: t("Low", "niski"), medium: t("Medium", "średni"),
    high: t("High", "wysoki"), xhigh: t("Extra high", "bardzo wysoki"), max: t("Maximum", "maksymalny"),
  };
  const familyName = family => ({ openai: "OpenAI", google: "Google", anthropic: "Anthropic" })[family] || family;
  const levels = Object.keys(levelNames);
  const modelEditor = get("modelEditor");
  let modelKey, modelRead = 0, editor, draft;

  function modelAccess() {
    const { catalog, host } = Hosts;
    if ((sync.connected || catalog?.remote || sync.tetRouteId || sync.status === "locked") &&
        (!pairFleet || pairFleet !== sync.fleet || !signedIn())) return null;
    if (Hosts.managed) return {};
    if (catalog) return { account: catalog.account, homeEnvironmentId: catalog.homeEnvironmentId, remote: !!catalog.remote };
    if (host.enabled && !sync.tetRouteId) return { environmentId: host.environmentId };
    return {};
  }

  let integrationKey, integrationSession;
  async function renderIntegrations() {
    const access = modelAccess();
    const focus = contextForTab()?.integrationId;
    const key = shown !== "integrations" ? null : JSON.stringify([access, focus, Hosts.catalog?.available,
      Hosts.catalog?.spaces?.map(({ id, name, archived }) => [id, name, archived])]);
    if (key === integrationKey) return;
    integrationKey = key;
    integrationSession?.abort();
    const root = get("integrationList");
    root.replaceChildren();
    if (!key) return;
    if (!access?.homeEnvironmentId || !Hosts.catalog?.available) {
      root.append(element("p", t("Unlock Fleet and connect to Tet to manage integrations.",
        "Odblokuj Flotę i połącz się z Tetem, żeby zarządzać integracjami.")), button(sections.fleet, () => show("fleet")));
      return;
    }
    integrationSession = new AbortController();
    const signal = AbortSignal.any([controller.signal, integrationSession.signal]);
    const { integrations } = await import("./integrations.js");
    if (signal.aborted) return;
    const { authorize, redirectUri } = ChromeUtils.importESModule("resource:///modules/NostrekaSignIn.sys.mjs");
    integrations(root, { focus, signal, redirectUri, spaces: Hosts.catalog.spaces,
      authorize: begin => authorize(win(), begin, signal, Nostreka.openProviderSignIn),
      call(params) {
        signal.throwIfAborted();
        return Hosts.broker("integrations", { ...access, params });
      } });
  }

  let scheduledSession, scheduledKey;
  async function renderScheduledTasks() {
    if (shown !== "scheduled") {
      scheduledSession?.controller.abort();
      scheduledSession = null;
      get("scheduledList").replaceChildren();
      return;
    }
    const computers = () => Hosts.allHosts().filter(host => !host.denied)
      .map(({ environmentId, name, ready }) => ({ environmentId, name, ready }));
    const key = JSON.stringify(computers());
    if (scheduledSession) {
      if (key !== scheduledKey) scheduledSession.page?.refresh();
      scheduledKey = key;
      return;
    }
    scheduledKey = key;
    const session = scheduledSession = { controller: new AbortController() };
    const signal = AbortSignal.any([controller.signal, session.controller.signal]);
    const { scheduledTasks } = await import("./scheduled-tasks.js");
    if (signal.aborted) return;
    session.page = scheduledTasks(get("scheduledList"), { computers, signal,
      call: (environmentId, params) => Hosts.broker("scheduledTasks", { ...params, environmentId }),
      threadTitle: (environmentId, threadId) => Hosts.hostFor(environmentId)?.threads.get(threadId)?.title,
      openThread: (environmentId, threadId) => Nostreka.openHostThread(win(), environmentId, threadId) });
  }

  function modelChoice(label, value, options, onChange) {
    const field = element("label", label);
    const select = element("select");
    for (const [id, name] of options) select.append(option(name, id));
    if (!options.some(([id]) => id === value)) select.append(option(value + " · " + t("Unavailable", "Niedostępny"), value));
    select.value = value;
    select.addEventListener("change", () => onChange(select.value));
    field.append(select);
    return field;
  }

  function modelCheck(label, checked, onChange) {
    const field = element("label");
    field.className = "choice";
    const input = element("input");
    input.type = "checkbox";
    input.checked = checked;
    input.addEventListener("change", () => onChange(input.checked));
    field.append(input, label);
    return field;
  }

  const modelId = model => model.harness + "/" + (model.slug ?? model.model);
  const candidateKey = (target, model = target) => JSON.stringify([modelId(model),
    target.options.map(o => [o.id, o.value]).sort()]);
  const catalogEntry = target => editor.models.get(modelId(target)) ?? editor.aliases.get(modelId(target));
  const targetFor = model => ({ harness: model.harness, model: model.slug, options: [] });
  const controlLabel = c => c.reasoning ? t("Effort", "Wysiłek") :
    c.id === "fastMode" ? t("Fast mode", "Tryb szybki") :
    c.id === "serviceTier" ? t("Service tier", "Poziom usługi") : c.label;

  // Different host versions can expose different choices for the same portable target.
  function catalogModels(hosts) {
    const models = new Map();
    const aliases = new Map();
    for (const host of hosts) {
      if (!host.ready) continue;
      for (const model of host.models) {
        const id = modelId(model);
        if (!models.has(id)) models.set(id, { ...model, controls: [], variants: [] });
        const entry = models.get(id);
        for (const alias of model.aliases ?? []) aliases.set(model.harness + "/" + alias, entry);
        entry.variants.push(model.controls);
        for (const control of model.controls) {
          const known = entry.controls.find(c => c.id === control.id);
          if (!known) entry.controls.push(structuredClone(control));
          else if (known.type === "select" && control.type === "select") {
            for (const choice of control.options) {
              if (!known.options.some(o => o.id === choice.id)) known.options.push(choice);
            }
          }
        }
      }
    }
    return { models, aliases };
  }

  function validateDraft() {
    const { currentPolicy } = editor;
    const saved = new Set(Object.values(currentPolicy?.classes ?? {}).flatMap(t => t.targets.map(target => candidateKey(target))));
    for (const level of levels) {
      const { enabled, targets } = draft.policy.classes[level];
      const prefix = levelNames[level] + " · ";
      if (enabled && !targets.length) return prefix + t("Add a model or disable this tier.", "Dodaj model lub wyłącz ten poziom.");
      const seen = new Set();
      for (const target of targets) {
        const entry = catalogEntry(target);
        if (!saved.has(candidateKey(target)) && !entry?.variants.some(controls => target.options.every(({ id, value }) => {
          const control = controls.find(c => c.id === id);
          return control?.type === "boolean" ? typeof value === "boolean" : control?.options?.some(o => o.id === value);
        }))) return prefix + t("Check the model and its options.", "Sprawdź model i jego opcje.");
        const key = candidateKey(target, entry);
        if (seen.has(key)) return prefix + t("Remove the duplicate or change its options.", "Usuń duplikat lub zmień opcje.");
        seen.add(key);
      }
    }
    if (draft.policy.boostedFamilies.some(f => !editor.families.has(f) && !currentPolicy?.boostedFamilies?.includes(f))) {
      return t("Clear unavailable preferred families.", "Odznacz niedostępne rodziny.");
    }
  }

  function modelFeedback() {
    const problem = validateDraft();
    const conflict = draft.revision !== editor.revision;
    get("saveModels").disabled = !!problem || !draft.dirty || conflict;
    get("discardModels").disabled = !draft.dirty;
    get("keepModels").hidden = !conflict;
    message("modelFeedback", conflict ? t("The saved policy changed. Choose which version to keep.",
      "Zapisane ustawienia zmieniły się. Wybierz wersję, którą chcesz zachować.") :
      problem || (draft.dirty ? t("Unsaved changes", "Niezapisane zmiany") : ""), conflict || !!problem);
  }

  function editTier(panel, level) {
    panel.replaceChildren();
    const tier = draft.policy.classes[level];
    const { targets } = tier;
    const change = () => { draft.dirty = true; modelFeedback(); };
    panel.append(modelCheck(t("Enable tier", "Włącz poziom"), tier.enabled, value => {
      tier.enabled = value;
      change();
    }));
    function redraw(index) {
      change();
      editTier(panel, level);
      const rows = panel.querySelectorAll(".candidate");
      (rows[index]?.querySelector("select") ?? panel.lastElementChild).focus();
    }
    targets.forEach((target, index) => {
      const row = element("div");
      row.className = "candidate";
      const entry = catalogEntry(target);
      row.append(modelChoice((index + 1) + ". " + t("Model · harness", "Model · narzędzie"), modelId(entry ?? target),
        Array.from(editor.models, ([id, m]) => [id, m.slug + " · " + m.harness]), id => {
          targets[index] = targetFor(editor.models.get(id));
          redraw(index);
        }));
      for (const control of entry?.controls ?? []) {
        const { id, type, reasoning } = control;
        const selected = target.options.find(o => o.id === id);
        const choices = type === "boolean" ? [["true", t("On", "Wł.")], ["false", t("Off", "Wył.")]] :
          control.options.map(o => [o.id, reasoning ? efforts[o.id] || o.label : o.label]);
        choices.unshift(["", t("Default", "Domyślne")]);
        row.append(modelChoice(controlLabel(control),
          String(selected?.value ?? ""), choices, value => {
            target.options = target.options.filter(o => o.id !== id);
            if (value) target.options.push({ id, value: type === "boolean" ? value === "true" : value });
            change();
          }));
      }
      const actions = element("div");
      actions.className = "actions";
      for (const [offset, symbol, label] of [[-1, "↑", t("Move up", "Przenieś wyżej")], [1, "↓", t("Move down", "Przenieś niżej")]]) {
        const next = index + offset;
        const move = button(symbol, () => {
          [targets[index], targets[next]] = [targets[next], targets[index]];
          redraw(next);
        });
        move.title = label;
        move.setAttribute("aria-label", label + " · " + target.model);
        move.disabled = next < 0 || next >= targets.length;
        actions.append(move);
      }
      const remove = button(t("Remove", "Usuń"), () => {
        targets.splice(index, 1);
        redraw(Math.min(index, targets.length - 1));
      });
      remove.setAttribute("aria-label", remove.textContent + " · " + target.model);
      actions.append(remove);
      row.append(actions);
      panel.append(row);
    });
    const first = Array.from(editor.models.values()).find(m => !targets.some(row => catalogEntry(row) === m)) ??
      editor.models.values().next().value;
    const add = button(t("+ Add model", "+ Dodaj model"), () => {
      targets.push(targetFor(first));
      redraw(targets.length - 1);
    });
    add.disabled = !first || targets.length >= 32;
    panel.append(add);
  }

  function expandedTiers() {
    return new Set(Array.from(get("tiers").querySelectorAll("details[open]"), node => node.dataset.level));
  }

  function drawModels(open = expandedTiers()) {
    const { tiers, families, hosts, revision } = editor;
    const list = get("tiers");
    list.replaceChildren();
    for (const level of levels) {
      const tier = tiers.find(row => row.complexity === level);
      const winner = tier?.winner;
      const preview = element("div");
      preview.className = "tier-preview";
      const selection = element("div");
      selection.append(element("strong", winner?.model || (tier?.enabled === false ? states.disabled :
        tier?.status === "waiting" ? t("Waiting", "Oczekuje") : t("No available model", "Brak dostępnego modelu"))));
      if (winner) {
        const controls = catalogEntry(winner)?.controls ?? [];
        const effort = tier.reasoning;
        const values = winner.options.map(({ id, value }) => {
          const control = controls.find(c => c.id === id);
          if (id === effort?.id || control?.reasoning) return t("Effort · ", "Wysiłek · ") + (efforts[value] || value);
          return (control ? controlLabel(control) : id) + " · " + (typeof value === "boolean" ? (value ? t("On", "Wł.") : t("Off", "Wył.")) : value);
        });
        if (effort && !winner.options.some(o => o.id === effort.id)) {
          values.push(t("Effort · ", "Wysiłek · ") + (efforts[effort.value] || effort.value || t("Default", "Domyślny")));
        }
        selection.append(element("small", [familyName(winner.modelFamily), ...values].join(" · ")));
      }
      const limits = element("div");
      const shown = new Set();
      for (const { modelFamily, headroom } of tier?.alternatives ?? []) {
        if (shown.has(modelFamily)) continue;
        shown.add(modelFamily);
        const value = Number.isFinite(headroom) ? Math.round(headroom * 100) + "%" : "—";
        limits.append(element("small", familyName(modelFamily) + " " + value));
      }
      preview.append(element("h3", levelNames[level]), selection, limits);
      const row = element("li");
      if (draft) {
        const details = element("details");
        details.dataset.level = level;
        details.open = open.has(level);
        const summary = element("summary");
        summary.append(preview);
        const panel = element("div");
        panel.className = "tier-edit";
        if (details.open) editTier(panel, level);
        details.addEventListener("toggle", () => {
          if (details.isConnected && details.open && !panel.childElementCount) editTier(panel, level);
        });
        details.append(summary, panel);
        row.append(details);
      } else row.append(preview);
      list.append(row);
    }
    get("boosts").replaceChildren();
    get("routingList").replaceChildren();
    get("modelActions").hidden = !draft;
    get("preferences").hidden = !draft || (!families.size && !draft.policy.boostedFamilies.length);
    if (draft) {
      const boosted = draft.policy.boostedFamilies;
      for (const family of new Set([...families, ...boosted])) {
        const name = familyName(family) + (families.has(family) ? "" : t(" (unavailable)", " (niedostępna)"));
        get("boosts").append(modelCheck(name, boosted.includes(family), checked => {
          if (checked) boosted.push(family);
          else boosted.splice(boosted.indexOf(family), 1);
          draft.dirty = true;
          modelFeedback();
        }));
      }
      modelFeedback();
    }
    for (const host of hosts.filter(h => "override" in h || !h.ready)) {
      const row = element("li");
      row.className = "row";
      const label = element("div");
      label.append(element("strong", host.name), element("small", host.unsupported ?
        t("Sync unavailable", "Synchronizacja niedostępna") : !host.ready ? "Offline" :
        host.override ? t("Local override", "Ustawienia lokalne") :
        host.revision !== revision ? t("Sync pending", "Czeka na synchronizację") :
        revision ? t("Uses Fleet policy", "Używa ustawień Floty") : t("Automatic defaults", "Ustawienia domyślne")));
      row.append(label);
      if (host.override && revision) row.append(button(t("Use Fleet policy", "Użyj ustawień Floty"),
        () => saveModels({ environmentId: host.environmentId, hostRevision: host.revision, expectedRevision: revision })));
      get("routingList").append(row);
    }
    get("routingHosts").hidden = !get("routingList").children.length;
  }

  function startDraft() {
    const { seedTiers, currentPolicy, revision, scope } = editor;
    const classes = {};
    for (const level of levels) {
      const tier = seedTiers.find(row => row.complexity === level);
      const targets = (tier?.alternatives ?? []).filter(catalogEntry)
        .map(({ harness, model, options }) => ({ harness, model, options }));
      classes[level] = { enabled: tier?.enabled !== false && !!targets.length, targets };
    }
    const policy = structuredClone(currentPolicy ?? { schemaVersion: 2, classes });
    policy.boostedFamilies ??= [];
    return { policy, revision, scope, dirty: false };
  }

  // A home that predates the setting shows no section for it.
  async function renderTetModel(access, read) {
    const call = params => Hosts.broker("tetModel", { ...access, params });
    const [settings, { tetModel }] = await Promise.all([call({}).catch(() => null), import("./tet-model.js")]);
    if (!settings?.providers || read !== modelRead || controller.signal.aborted) return;
    get("tetModel").replaceChildren(tetModel(settings, call));
  }

  let pendingDraft, expandedScope, openTiers;
  async function renderModels(force = false) {
    const access = modelAccess();
    const owner = Hosts.defaultHost();
    const visible = shown === "models";
    const preview = access && owner?.ready && !owner.denied && (!owner.routeId || hostRoute(owner));
    const projectId = preview ? Hosts.projectFor(owner)?.id : null;
    const scope = JSON.stringify([pairFleet?.owner, pairFleet?.recipient, access]);
    const key = JSON.stringify([visible, scope, Hosts.catalog?.available, Hosts.catalog?.routingHostVersion,
      Hosts.allHosts().map(h => [h.environmentId, h.ready, h.denied]),
      pairFleet && sync.devices.filter(d => d.operator).map(d => [d.id, d.online, d.blocked]),
      preview && owner.environmentId, projectId, preview && hostLabel(owner)]);
    if (!force && modelKey === key) return;
    modelKey = key;
    const read = ++modelRead;
    if (editor) {
      expandedScope = editor.scope;
      openTiers = expandedTiers();
    }
    if (draft?.dirty || draft?.saving) pendingDraft = draft;
    draft = editor = null;
    modelEditor.hidden = true;
    modelEditor.disabled = false;
    for (const id of ["tiers", "boosts", "routingList"]) get(id).replaceChildren();
    for (const id of ["modelHost", "tierHint", "modelFeedback", "modelStatus"]) message(id, "");
    get("review").hidden = !access || !Hosts.catalog?.available;
    get("refreshModels").hidden = !access;
    get("refreshModels").disabled = false;
    get("modelSetup").hidden = !access || !!preview;
    get("tetModel").replaceChildren();
    if (!visible) return;
    if (access?.homeEnvironmentId && Hosts.catalog.available) void renderTetModel(access, read);
    if (!access) {
      message("modelStatus", t("Unlock Fleet to manage models.", "Odblokuj Flotę, żeby zarządzać modelami."));
      return;
    }
    if (pendingDraft?.scope === scope && pendingDraft.saving) {
      get("refreshModels").disabled = true;
      message("modelStatus", t("Saving…", "Zapisuję…"));
      return;
    }
    const editable = access.homeEnvironmentId ? Hosts.catalog.available : access.environmentId && Hosts.host.ready;
    if (!preview && !editable) {
      message("modelStatus", t("Connect to Tet or choose an online conversation host.",
        "Połącz się z Tetem lub wybierz dostępny komputer do rozmów."));
      return;
    }
    get("refreshModels").disabled = true;
    message("modelStatus", t("Checking…", "Sprawdzam…"));
    const [settings, live] = await Promise.all([
      editable && Hosts.broker("routingSettings", access).catch(() => null),
      preview && Hosts.broker("modelRouting", { environmentId: owner.environmentId, projectId }).catch(() => null),
    ]);
    if (read !== modelRead || controller.signal.aborted || !modelAccess()) return;
    get("refreshModels").disabled = false;
    const tiers = live?.length ? live : settings?.tiers ?? [];
    const hosts = settings?.hosts ?? [];
    const { models, aliases } = catalogModels(hosts);
    const families = new Set(Array.from(models.values(), m => m.modelFamily));
    // The selected conversation host can have a local override. Only seed Fleet from Tet.
    const seedTiers = access.homeEnvironmentId ? settings?.tiers ?? [] : tiers;
    const missingPreview = settings && !settings.currentPolicy && !seedTiers.length;
    editor = { ...settings, access, scope, tiers, seedTiers, hosts, models, aliases, families };
    if (settings && !missingPreview) {
      draft = pendingDraft?.scope === scope ? pendingDraft : startDraft();
      pendingDraft = null;
    }
    const name = live?.length ? hostLabel(owner) : settings?.host;
    const override = live?.length && hosts.some(h => h.environmentId === owner.environmentId && h.override);
    message("modelHost", name ? t("Live preview · ", "Podgląd na żywo · ") + name +
      (override ? t(" · Local override", " · Ustawienia lokalne") : "") : "");
    message("modelStatus", !settings ? t("Editing unavailable. Check your connection and access to Tet.",
      "Edycja niedostępna. Sprawdź połączenie i dostęp do Teta.") :
      missingPreview ? t("Couldn’t load the initial Auto settings. Select Refresh to try again before editing.",
        "Nie udało się wczytać początkowych ustawień Auto. Przed edycją wybierz Odśwież, żeby spróbować ponownie.") :
      !models.size ? t("Connect a provider to add models.", "Połącz się z dostawcą, żeby dodać modele.") :
      !tiers.length ? t("Preview unavailable.", "Podgląd niedostępny.") : "");
    message("tierHint", (draft ? (pairFleet && access.homeEnvironmentId ?
      t("Expand a tier to edit the Fleet policy.", "Rozwiń poziom, żeby zmienić ustawienia Floty.") :
      t("Expand a tier to edit models on this computer.", "Rozwiń poziom, żeby zmienić modele na tym komputerze.")) + " " : "") +
      t("Percentages show headroom by family.", "Procenty pokazują zapas dla każdej rodziny."));
    if (!draft && !tiers.length) return;
    drawModels(expandedScope === scope ? openTiers : new Set());
    modelEditor.hidden = false;
  }

  async function saveModels(reset) {
    if (!editor || !draft || modelEditor.disabled || JSON.stringify(modelAccess()) !== JSON.stringify(editor.access)) return;
    if (!reset && (validateDraft() || draft.revision !== editor.revision || !draft.dirty)) return;
    const current = editor;
    const submitted = draft;
    submitted.saving = true;
    modelEditor.disabled = get("refreshModels").disabled = true;
    message("modelFeedback", t("Saving…", "Zapisuję…"));
    let error;
    try {
      const result = await Hosts.broker(reset ? "resetModelRouting" : "updateModelRouting", { ...current.access,
        params: reset ?? { expectedRevision: submitted.revision, policy: submitted.policy } });
      if (!reset) {
        submitted.dirty = false;
        submitted.revision = result.revision;
      }
    } catch (failure) {
      error = failure;
    } finally {
      submitted.saving = false;
    }
    if (controller.signal.aborted || (current !== editor && pendingDraft !== submitted)) return;
    if (!submitted.dirty && pendingDraft === submitted) pendingDraft = null;
    if (!error || error.status === 409 || current !== editor) await renderModels(true);
    if (!draft || editor.scope !== current.scope) return;
    modelEditor.disabled = get("refreshModels").disabled = false;
    if (draft.revision !== editor.revision) return;
    if (!error) {
      if (!draft.dirty) message("modelFeedback", t("Saved", "Zapisano"));
    } else if (error.status === 409) {
      message("modelFeedback", t("Settings changed. Review the current version before trying again.",
        "Ustawienia zmieniły się. Przejrzyj bieżącą wersję i spróbuj ponownie."), true);
    } else {
      message("modelFeedback", error.status === 400 ?
        t("Check the models and options against the latest catalog.", "Sprawdź modele i opcje w aktualnym katalogu.") :
        t("Couldn’t confirm the save. Your edits are here. Check access and refresh.",
          "Nie udało się potwierdzić zapisu. Zmiany są w szkicu. Sprawdź dostęp i odśwież."), true);
    }
  }

  get("saveModels").addEventListener("click", () => saveModels());
  get("discardModels").addEventListener("click", () => {
    draft = startDraft();
    drawModels();
  });
  get("keepModels").addEventListener("click", () => {
    draft.revision = editor.revision;
    modelFeedback();
  });
  get("review").addEventListener("click", () => {
    Nostreka.reviewModels(win()).catch(() => message("status",
      t("Couldn’t update Tet’s draft. Try again.", "Nie udało się uzupełnić szkicu Teta. Spróbuj ponownie."), true));
  });
  get("refreshModels").addEventListener("click", () => renderModels(true));

  let libraryKey, libraryId, session, ui;
  function closeLibrary() {
    session?.close();
    session = null;
    if (libraryId) Hosts.broker("close", { id: libraryId }).catch(() => {});
    libraryId = null;
    ui?.reset();
    get("library").replaceChildren();
    get("editorSync").replaceChildren();
  }

  async function renderLibrary() {
    const { catalog, host } = Hosts;
    const remote = !!catalog?.remote;
    const environmentId = catalog?.homeEnvironmentId || host.environmentId;
    const { spaceId = "personal", work } = contextForTab() ?? {};
    const view = { mode: "tet", environmentId, spaceId };
    const access = guidanceAccess(view);
    const key = shown !== "guidance" ? null :
      JSON.stringify([environmentId, spaceId, work, remote, catalog?.account, access, host.ready, !!pairFleet, !!catalog?.guidanceSync]);
    if (key === libraryKey) return;
    libraryKey = key;
    closeLibrary();
    if (!key) return;
    const library = get("library");
    if (Hosts.managed || (!remote && !host.ready)) {
      library.append(element("p", Hosts.managed ? t("This library is managed externally.", "Biblioteką zarządza administrator.") :
        t("Start local AI to use Rules & Skills without Connect.", "Uruchom lokalne AI, żeby korzystać z zasad i umiejętności bez Connect.")));
      if (!Hosts.managed) library.append(button(sections.computer, () => show("computer")));
      return;
    }
    const current = () => libraryKey === key && !controller.signal.aborted && (!remote ||
      (pairFleet && pairFleet === sync.fleet && guidanceAccess(view)?.grant === access?.grant));
    const id = crypto.randomUUID();
    function manage(method, params) {
      const owner = win();
      return manageGuidance({ view, win: owner }, method, params, call, () => {
        if (owner !== win() || !current() || document.hidden) return false;
        if (method === "guidanceOptions") return true;
        return method === "syncGuidance" || method === "unsyncGuidance" ? !get("syncPanel").hidden : !library.hidden;
      }, confirmed);
    }
    if (remote && !access?.grant) {
      library.append(element("p", !access ? t("Unlock Fleet and connect to Tet home to edit the library.",
        "Odblokuj Flotę i połącz się z domem Teta, żeby edytować bibliotekę.") :
        t("Allow this browser to edit Rules & Skills on Tet home.", "Zezwól tej przeglądarce na edycję zasad i umiejętności w domu Teta.")));
      library.append(access ? button(t("Allow editing", "Zezwól na edycję"), () =>
        run(() => manage("allowGuidance", { spaceId }))) : button(sections.fleet, () => show("fleet")));
      return;
    }
    libraryId = id;
    const context = work || catalog?.contact || {};
    function call(method, params) {
      if (!current() || libraryId !== id) throw new DOMException("Access ended", "AbortError");
      return Hosts.broker("call", { id, method, params: { ...params, environmentId, spaceId, context, workPreview: work } });
    }
    async function request(method, params) {
      try {
        return await (["guidanceOptions", "shareGuidance", "unshareGuidance", "importGuidance", "revokeImportGuidance",
          "revokeGuidance", "syncGuidance", "unsyncGuidance"].includes(method) ? manage(method, params) : call(method, params));
      } catch (e) {
        if (e.name === "AbortError") throw e;
        throw Object.assign(new Error(e.status === 409 ? t("Entries changed. Review the current version.",
          "Wpisy się zmieniły. Sprawdź obecną wersję.") : t("Check access and try again.", "Sprawdź dostęp i spróbuj ponownie.")),
          { status: e.status });
      }
    }
    library.append(element("p", t("Loading…", "Wczytywanie…")));
    try {
      const [{ guidance }, { createGuidance }] = await Promise.all([import("./guidance.js"), import("./guidance-session.js")]);
      const bridge = await import("./bridge.js");
      ui = await import("./ui.js");
      if (!current() || libraryId !== id) return;
      bridge.bindLibrary(request);
      const target = await Hosts.broker("open", { id, mode: "guidance", environmentId, spaceId });
      if (!current() || libraryId !== id) {
        Hosts.broker("close", { id }).catch(() => {});
        return;
      }
      const state = { environmentId, spaceId, mode: work || target.standalone ? "thread" : "tet",
        guidanceHome: { environmentId, remote }, guidanceAccess: access };
      session = state.guidance = createGuidance(state, target);
      if (!catalog?.guidanceSync && remote) state.syncPanel = get("editorSync");
      const page = element("div");
      library.replaceChildren(element("p", t("Changes apply from your next message.", "Zmiany obowiązują od następnej wiadomości.")), page);
      session.reconcile().catch(() => {});
      await guidance(state, true, undefined, page);
    } catch {
      if (!current() || libraryId !== id) return;
      library.replaceChildren(element("p", t("Library unavailable. Check your connection and access.",
        "Biblioteka jest niedostępna. Sprawdź połączenie i uprawnienia.")),
        button(t("Retry", "Ponów"), () => { libraryKey = null; renderLibrary(); }));
    }
  }
  function libraryTab(syncing) {
    get("libraryTab").setAttribute("aria-pressed", String(!syncing));
    get("syncTab").setAttribute("aria-pressed", String(syncing));
    get("library").hidden = syncing;
    get("syncPanel").hidden = !syncing;
    if (shown === "guidance") renderGuidance(signedIn() ? pairFleet : null);
  }
  get("libraryTab").addEventListener("click", () => libraryTab(false));
  get("syncTab").addEventListener("click", () => libraryTab(true));
  libraryTab(false);

  function update() {
    renderEnrollment();
    renderFleet();
    renderRequests();
    renderDevices();
    renderAssignments();
    renderSync();
    renderLocalHost();
    renderHomes();
    renderModels();
    renderIntegrations();
    renderLibrary();
    renderScheduledTasks();
    const warning = error || pollError || (sync.pairingError || sync.routeError
      ? t("A host couldn’t connect. Check its address and access in Connect.", "Nie udało się połączyć z hostem. Sprawdź jego adres i dostęp w Connect.") : "");
    const local = sync.localUnlocked && t("Only local host access is unlocked. Fleet management needs Connect.",
      "Odblokowano tylko dostęp lokalny. Zarządzanie Flotą wymaga Connect.");
    if (!busy) message("status", warning || local || messages[sync.status] || "", !!warning);
  }
  function refreshHosts() {
    renderServers();
    update();
  }
  function clearSecrets() {
    clearPassphrase();
    get("credential").value = "";
    for (const field of get("usageDetails").querySelectorAll('input[type="password"]')) field.value = "";
    for (const field of get("integrationList").querySelectorAll('input[type="password"]')) field.value = "";
  }
  function open(panel) {
    shown = panel;
    if (panel) get("panel-" + panel).prepend(get("status"));
    get("account").open = false;
    if (!busy) error = "";
    clearSecrets();
    if (panel === "integrations") integrationKey = undefined;
    if (panel === "guidance") libraryTab(false);
    if (panel === "computer" || Object.hasOwn(managedPages, panel)) refreshLocal();
    update();
    if (panel === "fleet") refreshLoad();
    clearTimeout(timer);
    poll();
  }
  function showContext() {
    requestedComputer = contextForTab()?.providerEnvironmentId;
    if (requestedComputer) selectedComputer = "";
    open(shown);
  }
  window.addEventListener("nostreka-settings-context", showContext);
  document.addEventListener("paneshown", ({ detail: { category } }) => {
    if (category !== "paneSearchResults") open(Object.keys(sections).find(id => viewOf(id) === category));
  });
  function resumePolling() {
    if (controller.signal.aborted) return;
    clearTimeout(timer);
    if (document.hidden) {
      clearSecrets();
      checkController?.abort();
      return;
    }
    if (shown === "models" && !modelEditor.disabled) modelKey = null;
    update();
    if (session?.snapshot().drafts.length) session.reconcile().catch(() => {});
    else session?.refresh().catch(() => {});
    poll();
  }
  function revoked() {
    libraryKey = null;
    closeLibrary();
    update();
  }
  document.addEventListener("click", event => {
    if (!get("account").contains(event.target)) get("account").open = false;
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") get("account").open = false;
    if (event.key === "Enter" && !event.isComposing && ["passphrase", "repeatPhrase"].includes(event.target.id)) {
      event.preventDefault();
      get("unlock").click();
    }
  });
  const observers = [[refreshHosts, Hosts.hostsTopic], [update, Hosts.catalogTopic],
    [update, statusTopic], [revoked, guidanceRevokedTopic]];
  for (const [listener, topic] of observers) Services.obs.addObserver(listener, topic);
  document.addEventListener("visibilitychange", resumePolling);
  window.addEventListener("online", resumePolling);
  window.addEventListener("offline", resumePolling);
  window.addEventListener("pageshow", event => {
    if (event.persisted) location.reload();
  });
  window.addEventListener("pagehide", () => {
    clearSecrets();
    clearTimeout(timer);
    checkController?.abort();
    controller.abort();
    limitsSession?.abort();
    closeManagement();
    closeLibrary();
    for (const panel of panels) panel.replaceChildren();
    for (const [listener, topic] of observers) Services.obs.removeObserver(listener, topic);
  }, { once: true });
  showContext();
}

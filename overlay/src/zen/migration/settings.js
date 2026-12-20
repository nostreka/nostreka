// SPDX-License-Identifier: MPL-2.0
"use strict";

const { phrase } = ChromeUtils.importESModule("resource:///modules/NostrekaConnect.sys.mjs");
const { guidanceAccess, manageGuidance } = ChromeUtils.importESModule("resource:///modules/NostrekaGuidance.sys.mjs");
const Nostreka = ChromeUtils.importESModule("resource:///modules/Nostreka.sys.mjs");
const win = () => window.browsingContext.topChromeWindow;
const contextForTab = () => Nostreka.settingsContext(window.browsingContext.embedderElement);

const Hosts = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
const { sync, statusTopic, guidanceRevokedTopic } = ChromeUtils.importESModule("resource:///modules/NostrekaSync.sys.mjs");

const get = id => document.getElementById(id);
const pl = /^pl\b|-PL$/i.test(navigator.language);
const t = (english, polish) => pl ? polish : english;
const collections = { bookmarks: t("Bookmarks", "Zakładki"), history: t("Browsing history", "Historia przeglądania") };
const serviceNames = {
  host: t("Conversations and agents", "Rozmowy i agenci"), tet: "Tet",
  tools: t("Tools for Tet", "Narzędzia dla Teta"),
  storage: t("Space files", "Pliki Spaces"),
  manage: t("Provider management", "Zarządzanie dostawcami"),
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
    models: "M12 2 2 7l10 5 10-5zM2 12l10 5 10-5M2 17l10 5 10-5",
    guidance: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
    computer: "M2 4h20v13H2zM12 17v4m-5 0h10",
    browser: "M4 5h16v12H4zM2 20h20",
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

window.addEventListener("DOMContentLoaded", () => {
  const controller = new AbortController();
  const sections = {
    fleet: t("Fleet", "Flota"),
    providers: t("Providers", "Dostawcy"),
    models: t("Models (Auto)", "Modele (Auto)"),
    guidance: t("Rules & Skills", "Zasady i umiejętności"),
    computer: t("This computer & Sync", "Ten komputer i Sync"),
  };
  document.documentElement.lang = pl ? "pl" : "en";
  for (const node of document.querySelectorAll("[data-pl]")) node.textContent = t(node.textContent, node.dataset.pl);
  const nav = document.querySelector("nav");
  nav.ariaLabel = get("mobile").ariaLabel = t("Settings section", "Sekcja ustawień");
  for (const [id, label] of Object.entries(sections)) {
    const link = button(label, () => show(id));
    link.setAttribute("aria-controls", "panel-" + id);
    link.prepend(icon(id));
    nav.append(link);
    get("mobile").append(option(label, id));
    get("panel-" + id).querySelector("h1").textContent = label;
  }
  get("mobile").addEventListener("change", event => show(event.target.value));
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
    if (document.hidden || controller.signal.aborted || busy || polling || (!sync.connected && !sync.signIn)) return;
    if (Services.io.offline) return;
    polling = refresh();
    await polling;
    polling = null;
    if (!controller.signal.aborted && !busy) {
      update();
      refreshLoad();
      if (!document.hidden) timer = setTimeout(poll, 5000);
    }
  }

  async function run(action, progress = t("Saving…", "Zapisuję…"), failure) {
    if (busy) return;
    clearTimeout(timer);
    busy = get("panels").inert = true;
    error = pollError = "";
    message("status", progress);
    try {
      // Finish the in-flight roster read before applying the user’s choice.
      if (polling) await polling;
      if (!controller.signal.aborted) await action();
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
        busy = get("panels").inert = false;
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
  function renderGuidance(fleet) {
    const panel = get("guidanceSync");
    const { guidanceSync: options, homeEnvironmentId } = Hosts.catalog ?? {};
    const source = fleet?.hosts.find(h => h.id === options?.host && h.services.includes("tet"));
    const key = JSON.stringify([fleet?.hosts, options, homeEnvironmentId, fleet?.recipient, get("syncPanel").hidden]);
    if (guidanceKey === key) return;
    guidanceKey = key;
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
      row.append(element("strong", source.name + " → " + computer.name), stop);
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
    if (!panel.hidden) message("guidanceHint", t("Without an offline copy, rules and skills are available while Tet is online.",
      "Bez kopii offline zasady i umiejętności są dostępne, gdy Tet jest online."));
  }

  let fleetKey;
  const pins = [];
  const scopes = [];
  function renderFleet() {
    const pending = step === "pending" && !!sync.signIn;
    const id = pending ? sync.signIn.id : signedIn() ? sync.identity.id : null;
    const fleet = id && sync.fleet?.recipient === id ? sync.fleet : null;
    renderPairing(fleet);
    renderGuidance(!pending && !get("panel-guidance").hidden ? fleet : null);
    const setup = !!id && !pending && !fleet && sync.needsFleetSetup;
    const operators = setup ? sync.devices.filter(d => d.operator && !d.blocked && d.approvedBy === id && d.services?.length)
      .map(({ id, services }) => ({ id, services })) : [];
    const routes = fleet ? sync.services.filter(r => r.device === id) : [];
    // Polling must preserve edits, but never carry consent to a changed recipient or offer.
    const key = JSON.stringify([id, pending, setup, operators, fleet, routes]);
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
      pins.length = scopes.length = 0;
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
      get("offers").replaceChildren();
      get("shareSidebar").checked = false;
      if (fleet && fleet.recipient === id) {
        for (const { id: host, name, services } of fleet.hosts) {
          for (const service of ["host", "tet", "storage"]) {
            if (!services.includes(service) || routes.some(r => r.host === host && r.service === service)) continue;
            const check = element("input");
            check.type = "checkbox";
            const label = element("label");
            label.className = "choice";
            const title = service === "tet" ? t("Tet and its allowed tools", "Tet i dozwolone narzędzia") : serviceNames[service];
            label.append(check, title + " · ", element("bdi", name), element("code", host));
            get("offers").append(label);
            scopes.push({ check, grant: service === "tet" ? { host, service, allowTools: true } : { host, service } });
          }
        }
      }
    }
    get("includeSidebar").hidden = !pending || !fleet?.syncAvailable || sync.protectedSidebar;
    get("shareWarning").hidden = get("includeSidebar").hidden;
    get("accessChoices").hidden = !fleet || (!scopes.length && get("includeSidebar").hidden);
    if (get("includeSidebar").hidden) get("shareSidebar").checked = false;
    get("unlock").disabled = !id || (!!pollError && !sync.canUnlockLocal) || (setup && !pins.length);
    const selected = scopes.filter(s => s.check.checked).map(s => s.grant);
    const sidebar = !get("includeSidebar").hidden && get("shareSidebar").checked;
    get("homeConflict").hidden = !selected.length || sync.canGrantServices(selected);
    get("allow").disabled = !fleet || fleet.recipient !== id || !!pollError ||
      !get("homeConflict").hidden || (!selected.length && !sidebar);
    return { recipient: id, services: selected, sidebar };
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
    run(() => {
      renderFleet();
      if (key !== fleetKey || get("unlock").disabled || sync.fleet) return;
      return setup ? sync.setupFleet(passphrase, hosts, remember) : sync.unlockFleet(passphrase, remember);
    }, setup ? t("Setting up Fleet…", "Konfiguruję Flotę…") : t("Unlocking Fleet…", "Odblokowuję Flotę…"), setup ? t("Couldn’t set up Fleet. Check your hosts and connection.", "Nie udało się skonfigurować Floty. Sprawdź hosty i połączenie.")
      : t("Couldn’t unlock Fleet. Check your passphrase and connection.", "Nie udało się odblokować Floty. Sprawdź frazę i połączenie."));
  });
  get("accessChoices").addEventListener("change", renderFleet);
  get("allow").addEventListener("click", () => {
    const key = fleetKey;
    run(() => {
      const selection = renderFleet();
      if (key !== fleetKey || get("allow").disabled) return;
      return sync.allowFleet(selection);
    }, t("Allowing access…", "Nadaję dostęp…"), t("Couldn’t allow access. Check this computer and the selected services.", "Nie udało się nadać dostępu. Sprawdź ten komputer i wybrane usługi."));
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
    pairFleet = fleet;
    pairId = id;
    get("account").open = false;
    get("ownerFields").replaceChildren();
    if (fleet) ownerFields(get("ownerFields"));
    if (id) waitForLocal();
    else pairPage();
  }

  function pairPage(title, hint) {
    if (!busy && error) {
      error = "";
      message("status", pollError, !!pollError);
    }
    pairPanel.replaceChildren();
    pairPanel.hidden = !title;
    get("roster").hidden = !!title;
    if (!get("panel-fleet").hidden) window.scrollTo(0, 0);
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
    pairPage(t("Add computer", "Dodaj komputer"), t("Where is Nostreka AI running?", "Gdzie działa Nostreka AI?"));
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
    pairActions(t("Pair through a terminal", "Połącz przez terminal"), terminal);
  }

  function terminal() {
    pairPage(t("1 of 3 · Get the Host ID", "1 z 3 · Skopiuj Host ID"),
      t("Run this on the other computer and sign in. Paste the full Host ID from its terminal here.",
        "Na drugim komputerze uruchom polecenie i zaloguj się. Wklej tutaj pełny Host ID z jego terminala."));
    const origin = "'" + sync.origin.replaceAll("'", "'\\''") + "'";
    const command = element("code", "curl -fsSL https://nostreka.com/install-ai.sh | sh -s -- setup --origin " + origin);
    command.dir = "ltr";
    const id = element("input");
    id.type = "text";
    id.dir = "ltr";
    id.autocomplete = "off";
    id.spellcheck = false;
    const label = element("label", "Host ID");
    label.append(id);
    const modes = element("details");
    modes.append(element("summary", t("Roles and existing installations", "Role i istniejące instalacje")),
      element("p", t("Append --role agent for a host only or --role tet for a dedicated Tet home.",
        "Dopisz --role agent, jeśli komputer ma być tylko hostem, albo --role tet, jeśli ma być osobnym domem Teta.")),
      element("p", t("Pair an existing Nostreka AI installation", "Parowanie zainstalowanej wersji Nostreka AI")),
      element("code", "nostreka-ai connect pair --origin " + origin));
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
    pairPanel.append(code, label, element("p", storageAccess));
    const agents = services.includes("tools") ? agentSwitch(pairPanel, true) : null;
    const add = pairActions(t("Add computer", "Dodaj komputer"), () => {
      const privateName = name.value.trim();
      run(async () => {
        if (!privateName || sync.fleet !== fleet || (local && sync.localPair?.id !== id)) return;
        await sync.addFleetHost({ id, name: privateName, services, agents: !!agents?.checked });
        if (controller.signal.aborted) return;
        renderFleet();
        if (pairFleet?.owner !== fleet.owner || pairFleet.recipient !== fleet.recipient || !fleetHost(id)) return;
        pairPage(local ? t("Computer added", "Dodano komputer") :
          t("3 of 3 · Confirm on the other computer", "3 z 3 · Potwierdź na drugim komputerze"),
          local ? t("Return to Fleet to choose access for this computer.", "Wróć do Floty, żeby nadać temu komputerowi dostęp.")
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

  const agentsHere = t("Tet may run agents here", "Tet może tu uruchamiać agentów");
  const storageAccess = t("Hosts running Tet, conversations or tools can read and write Space files on all storage hosts.",
    "Hosty obsługujące Teta, rozmowy lub narzędzia mogą czytać i zapisywać pliki Spaces na wszystkich hostach z magazynem plików.");

  function agentSwitch(panel, checked) {
    const label = element("label");
    label.className = "choice";
    const toggle = element("input");
    toggle.type = "checkbox";
    toggle.setAttribute("role", "switch");
    toggle.checked = checked;
    label.append(toggle, agentsHere);
    panel.append(label);
    return toggle;
  }

  function saveRoles(fleet, selection) {
    run(() => sync.saveFleetRoles(fleet, selection), undefined, e => e.status === 409
      ? t("Roles changed. Lock Fleet and unlock it again.", "Role się zmieniły. Zablokuj Flotę i odblokuj ją ponownie.") : "");
  }

  let reviewedFleet, reviewedHosts;
  function renderRoleReview() {
    const ids = pairFleet?.hosts.map(h => h.id).join();
    if (reviewedFleet === pairFleet && reviewedHosts === ids) return;
    const fleet = reviewedFleet = pairFleet;
    reviewedHosts = ids;
    const panel = get("hostRoles");
    panel.replaceChildren();
    if (fleet?.roles?.error) {
      panel.append(element("p", t("Couldn’t apply host access. Lock Fleet and unlock it again.",
        "Nie udało się zastosować uprawnień hostów. Zablokuj Flotę i odblokuj ją ponownie.")));
    }
    const proposal = fleet?.roles?.proposal;
    if (!proposal || !fleet.hosts.some(h => !h.roles)) return;
    panel.append(element("h3", t("Review host roles", "Sprawdź role hostów")),
      element("p", t("These suggestions come from current connections. Confirm the roles to apply them on every unlock.",
        "Propozycje wynikają z obecnych połączeń. Potwierdź role, żeby stosować je przy każdym odblokowaniu Floty.")),
      element("p", storageAccess));
    const reviewed = fleet.hosts.map(h => h.id);
    const homes = fleet.unlistedHosts.some(h => h.roles?.home) ? [] : fleet.hosts.filter(h => h.services.includes("tet"));
    let home = homes.some(h => h.id === proposal.home) ? proposal.home : null;
    const choices = new Map();
    const confirm = button(t("Confirm roles", "Potwierdź role"), () => {
      const agents = [...choices].filter(([, toggle]) => toggle.checked).map(([id]) => id);
      saveRoles(fleet, { home, agents, reviewed });
    });
    confirm.disabled = homes.length > 0 && !home;
    for (const host of fleet.hosts) {
      const row = element("div");
      row.className = "row";
      row.append(element("bdi", host.name), element("small", host.services.map(s => serviceNames[s]).join(" · ")));
      if (homes.includes(host)) {
        const label = element("label");
        label.className = "choice";
        const selected = element("input");
        selected.type = "radio";
        selected.name = "roleHome";
        selected.checked = home === host.id;
        selected.addEventListener("change", () => { home = host.id; confirm.disabled = false; });
        label.append(selected, t("Tet home", "Dom Teta"));
        row.append(label);
      }
      if (host.services.includes("tools")) choices.set(host.id, agentSwitch(row, proposal.agents.includes(host.id)));
      panel.append(row);
    }
    panel.append(confirm);
  }

  function manage(device, panel) {
    const target = deviceName(device.id);
    function row(name, label, action) {
      const item = element("div");
      item.className = "row";
      item.append(element("bdi", name));
      if (action) {
        const control = button(label, action);
        control.setAttribute("aria-label", `${label} · ${name} · ${target}`);
        item.append(control);
      } else item.append(element("p", label));
      panel.append(item);
    }
    if (sync.canApprove && device.sidebar && !device.here && !device.operator && !device.blocked && !sync.protectedSidebar) {
      for (const [name, title] of Object.entries(collections)) {
        const { granted, canGrant } = sync.access(name, device.id);
        if (!canGrant || (granted && device.manager) || offline()) {
          if (granted) row(title, t("Granted", "Dostęp nadany"));
          continue;
        }
        const label = granted ? t("Revoke", "Cofnij") : t("Allow", "Zezwól");
        row(title, label, () => {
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
      }
    }
    const fleet = pairFleet;
    const routes = [...sync.services, ...(sync.canApprove ? [] : fleet.roles?.routes ?? [])]
      .filter(r => r.device === device.id || r.host === device.id);
    for (const route of routes) {
      if (fleet.unlistedHosts.some(h => h.id === route.host || h.id === route.device)) continue;
      const peer = deviceName(route.device === device.id ? route.host : route.device);
      const storage = route.service === "storage";
      const name = storage
        ? route.host === device.id ? t(`Space files for ${peer}`, `Pliki Spaces dla ${peer}`)
          : t(`Space files from ${peer}`, `Pliki Spaces z ${peer}`)
        : `${serviceNames[route.service]} ${route.device === device.id ? "←" : "→"} ${peer}`;
      const tools = route.service === "tools" && fleetHost(route.host)?.services.includes("tools") &&
        fleetHost(route.device)?.services.includes("tet");
      if (route.pending) row(name, t("Revocation pending", "Trwa cofanie dostępu"));
      else if (tools && fleetHost(route.host).roles && !fleet.roles?.proposal) {
        row(name, t("Revoke", "Cofnij"), () => {
          const worker = deviceName(route.host, true);
          if (window.confirm(t(`Stop Tet from running agents on ${worker}?`, `Zabronić Tetowi uruchamiania agentów na ${worker}?`))) {
            saveRoles(fleet, { host: route.host, enabled: false });
          }
        });
      } else if (tools || storage && fleetHost(route.device) || !sync.canApprove && route.service !== "manage") {
        row(name, t("Granted", "Dostęp nadany"));
      } else row(name, t("Revoke", "Cofnij"), () => {
        const question = storage
          ? t(`Revoke access for ${deviceName(route.device)} to Space files on ${deviceName(route.host)}?`,
            `Cofnąć urządzeniu ${deviceName(route.device)} dostęp do plików Spaces na ${deviceName(route.host)}?`)
          : t(`Revoke ${name} for ${target}? Independent pairings stay connected.`,
            `Cofnąć dostęp do usługi ${name} dla ${target}? Pozostałe połączenia pozostaną aktywne.`);
        if (window.confirm(question)) run(() => sync.revoke(route.id));
      });
    }
    if (!sync.canApprove) return;
    if (!device.here) {
      const remove = button(t("Remove device", "Usuń urządzenie"), () => {
        if (window.confirm(t(`Remove ${target} and the operators it approved? Downloaded data stays on the device.`,
            `Usunąć ${target} i zatwierdzonych przez to urządzenie operatorów? Pobrane dane pozostaną na urządzeniu.`))) {
          run(() => sync.remove(device.id));
        }
      });
      remove.disabled = !device.canRemove;
      remove.className = "danger";
      panel.append(remove);
      if (!device.canRemove) panel.append(element("p", t("Keep a working manager and a sidebar reader. Remove readers from a manager with sidebar access.", "Zachowaj działającego administratora i urządzenie z dostępem do kart. Usuwaj takie urządzenia z profilu administratora z dostępem do kart.")));
    }
  }

  function showReading({ status, meters }, sample) {
    meters.replaceChildren();
    if (!sample) {
      status.textContent = t("No reading", "Brak pomiaru");
      return;
    }
    const { sampledAt, cpuUtilization, totalMemoryBytes, availableMemoryBytes } = sample;
    const time = new Date(sampledAt).toLocaleTimeString(navigator.language);
    // A cached sample or a skewed host clock must not suggest live utilization.
    if (Math.abs(Date.now() - sampledAt) > 30_000) {
      status.textContent = t("Outdated reading", "Pomiar nieaktualny") + " · " + time;
      return;
    }
    status.textContent = t("Sampled at ", "Pomiar ") + time;
    const gb = bytes => (bytes / 2 ** 30).toLocaleString(document.documentElement.lang, { maximumFractionDigits: 1 });
    const used = totalMemoryBytes - availableMemoryBytes;
    const cpu = cpuUtilization === null ? "—" : Math.round(cpuUtilization * 100) + "%";
    meters.append(element("span", "CPU " + cpu),
      element("span", `RAM ${Math.round(100 * used / totalMemoryBytes)}% · ${gb(used)}/${gb(totalMemoryBytes)} GB`));
  }

  let readings = [];
  async function refreshLoad() {
    const fleet = pairFleet;
    const rows = readings;
    if (!fleet || fleet !== sync.fleet || !rows.length || document.hidden || get("panel-fleet").hidden ||
        get("roster").hidden || get("refreshLoad").disabled) return;
    get("refreshLoad").disabled = true;
    await Promise.all(rows.map(async row => {
      for (const route of row.routes) {
        const sample = await sync.hostLoad(route).catch(() => null);
        if (controller.signal.aborted || fleet !== sync.fleet || rows !== readings || document.hidden ||
            get("panel-fleet").hidden || get("roster").hidden) return;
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
    box.append(edit);
    return box;
  }

  function deviceRow(device, open, editors) {
    const { id, blocked, online, operator, sidebar, here, manager } = device;
    const row = element("li");
    const state = blocked ? t("Blocked", "Zablokowano") : online === false ? "Offline" : online ? "Online" : "";
    if (!pairFleet) {
      row.className = "row";
      row.append(element("code", id), element("small", state));
      return row;
    }
    const host = fleetHost(id) ?? pairFleet.unlistedHosts.find(h => h.id === id);
    const kind = device.kind ?? pairFleet.devices[id]?.kind ?? (operator || host ? "host" : "browser");
    const roles = [
      here && t("This computer", "Ten komputer"),
      deviceKinds[kind],
      operator && "Operator",
      manager && t("Manage devices", "Zarządzanie urządzeniami"),
      sidebar && t("Tab access", "Dostęp do kart"),
      ...(host?.services ?? []).map(s => s === "tet" ? t("Tet home", "Dom Teta") : serviceNames[s]),
    ].filter(Boolean);
    const details = element("details");
    details.dataset.id = id;
    details.open = open.has(id);
    const summary = element("summary");
    const info = element("div");
    const name = privateName(device);
    info.append(element("strong", name || id.slice(0, 12) + "…"));
    if (state) {
      const badge = element("small", state);
      badge.className = online && !blocked ? "online" : "offline";
      info.append(badge);
    }
    info.append(element("small", roles.join(" · ")));
    const meters = element("div");
    meters.className = "load";
    summary.append(icon(kind), info, meters);
    const body = element("div");
    body.className = "detail";
    body.append(element("small", t("Device ID", "Identyfikator urządzenia")), element("code", id));
    const routes = sync.services.filter(r => r.host === id && r.device === pairFleet.recipient &&
      ["host", "tet", "storage"].includes(r.service) && !r.pending);
    if (routes.length && !blocked && online !== false && !offline() && !sync.routeError) {
      const status = element("small", t("Waiting for a reading…", "Czekam na pomiar…"));
      body.append(status);
      readings.push({ routes: routes.map(r => r.id), status, meters });
    }
    if (!blocked && fleetHost(id)?.roles && host.services.includes("tools") && !pairFleet.roles?.proposal) {
      const fleet = pairFleet;
      const toggle = agentSwitch(body, host.roles.agents);
      toggle.addEventListener("change", () => {
        const enabled = toggle.checked;
        toggle.checked = host.roles.agents;
        saveRoles(fleet, { host: id, enabled });
      });
    }
    if (!device.unlisted) {
      if (signedIn() && !blocked) body.append(editors.get(id) ?? deviceEditor(id, name, kind));
      manage(device, body);
    } else if (sync.canApprove && pairFleet.unlistedHosts.some(h => h.id === id)) {
      body.append(element("p", t("This host is missing from Connect. Remove its saved ID from Fleet?",
        "Tego hosta nie ma w Connect. Usunąć jego zapisany identyfikator z Floty?")));
      const remove = button(t("Remove", "Usuń"), () => run(() => sync.removeUnlistedHost(id)));
      remove.className = "danger";
      body.append(remove);
    }
    details.append(summary, body);
    row.append(details);
    return row;
  }

  let devicesKey, editorScope;
  function renderDevices() {
    renderRoleReview();
    // Keep roster order, then show pins missing from this device’s directory.
    const devices = signedIn() ? [...sync.devices] : [];
    for (const host of pairFleet ? [...pairFleet.hosts, ...pairFleet.unlistedHosts] : []) {
      if (!devices.some(d => d.id === host.id)) devices.push({ id: host.id, unlisted: true });
    }
    const key = JSON.stringify([devices, pairFleet?.hosts, pairFleet?.unlistedHosts, pairFleet?.devices, pairFleet?.recipient, pairFleet?.roles, offline(), sync.routeError,
      pairFleet && [sync.services, sync.canApprove, sync.protectedSidebar, sync.sharing,
        devices.map(d => Object.keys(collections).map(name => sync.access(name, d.id)))]]);
    if (key === devicesKey) return;
    devicesKey = key;
    get("hardware").hidden = !devices.length && get("addComputer").hidden;
    const list = get("devices");
    const open = new Set(Array.from(list.querySelectorAll("details[open]"), node => node.dataset.id));
    const scope = pairFleet && JSON.stringify([pairFleet.owner, pairFleet.recipient, sync.canApprove]);
    const editors = new Map();
    const focused = document.activeElement;
    if (scope && editorScope === scope) {
      for (const editor of list.querySelectorAll(".device-editor:has(input)")) {
        editors.set(editor.closest("details").dataset.id, editor);
      }
    }
    editorScope = scope;
    readings = [];
    list.replaceChildren(...devices.map(device => deviceRow(device, open, editors)));
    if (list.contains(focused)) focused.focus({ preventScroll: true });
    get("refreshLoad").hidden = !readings.length;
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
    if (sync.canApprove) return "start";
    return sync.canJoinSidebar ? "allow" : "waiting";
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
    waiting: t("The owner needs to start syncing tabs first.", "Najpierw właściciel musi włączyć synchronizację kart."),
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
        "On the owner’s computer, enable this data in Sync and grant access in Fleet.",
        "Na komputerze właściciela włącz te dane w Synchronizacji i nadaj dostęp we Flocie.") : "");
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

  const providers = get("providerDetails");
  const providerList = get("providerList");
  const refreshProviders = get("refreshProviders");
  let providerId = "", requestedProvider, providerKey, chipsKey, panel, auth;
  let latestReadId = 0, reading = false;
  message("providerModel", t("You can change the model and provider in Pro.",
    "Model i dostawcę możesz zmienić w widoku Pro."));
  message("refreshProviders", t("Check again", "Sprawdź ponownie"));
  const states = {
    ready: t("Ready", "Gotowy"),
    login: t("Sign in required", "Wymaga logowania"),
    disabled: t("Disabled", "Wyłączony"),
    missing: t("Not installed", "Niezainstalowany"),
    unavailable: t("Unavailable", "Niedostępny"),
    warning: t("Needs attention", "Wymaga uwagi"),
    error: t("Error", "Błąd"),
  };

  function closeProviders() {
    panel?.close();
    panel = auth = null;
    reading = false;
    providerList.replaceChildren();
    refreshProviders.disabled = false;
  }

  function renderProviders() {
    const hidden = get("panel-providers").hidden;
    const hosts = pairFleet?.hosts.filter(h => h.services.some(s => s === "host" || s === "tet")) ?? [];
    const requested = Hosts.allHosts().find(h => h.environmentId === requestedProvider);
    if (requested?.routeId && pairFleet) providerId = hostRoute(requested)?.host ?? "";
    if (!hosts.some(h => h.id === providerId)) providerId = "";
    const route = sync.services.find(r => r.service === "manage" && r.device === pairFleet?.recipient &&
      r.host === providerId && !r.pending);
    const online = sync.devices.find(d => d.id === providerId)?.online;
    const available = !Hosts.managed && Hosts.host.enabled && Hosts.host.ready;
    const locked = signedIn() && !pairFleet;
    const chips = JSON.stringify([providerId, hosts]);
    if (!hidden && chipsKey !== chips) {
      chipsKey = chips;
      const local = { id: "", name: t("This computer", "Ten komputer") };
      get("providerHosts").replaceChildren(...[local, ...hosts].map(({ id, name }) => {
        const chip = button(name, () => { requestedProvider = null; providerId = id; renderProviders(); });
        chip.className = "chip";
        chip.setAttribute("aria-pressed", String(providerId === id));
        return chip;
      }));
    }
    const key = JSON.stringify([hidden, providerId, route?.id, locked, providerId ? online : available,
      providerId && (offline() || sync.routeError), requestedProvider]);
    if (providerKey === key) return;
    providerKey = key;
    closeProviders();
    if (hidden) return;
    const access = get("providerAccess");
    access.replaceChildren();
    get("providerRevoke").replaceChildren();
    get("providerSetup").hidden = !!providerId || available || Hosts.managed;
    providers.hidden = true;
    if (locked) {
      access.append(button(t("Unlock Fleet", "Odblokuj Flotę"), () => {
        show("fleet");
        get("passphrase").focus();
      }));
      access.append(element("small", t("Unlock Fleet to manage providers on other computers.",
        "Odblokuj Flotę, żeby zarządzać dostawcami na innych komputerach.")));
    }
    if (!providerId && requestedProvider && requestedProvider !== Hosts.host.environmentId) {
      message("providerHint", t("Select a Fleet host to manage this provider.",
        "Wybierz host we Flocie, żeby zarządzać tym dostawcą."));
      return;
    }
    if (!providerId && !available) {
      message("providerHint", Hosts.managed ? t("Providers are managed externally.", "Dostawcami zarządza administrator.") :
        t("Start local AI to check providers.", "Uruchom lokalne AI, żeby sprawdzić dostawców."));
      return;
    }
    if (providerId && Hosts.managed) {
      message("providerHint", t("Switch to Connect hosts before managing providers.",
        "Przełącz się na hosty Connect, żeby zarządzać dostawcami."));
      access.append(button(t("This computer & Sync", "Ten komputer i Sync"), () => show("computer")));
      return;
    }
    if (providerId && !route) {
      message("providerHint", t("Conversation access doesn’t include provider settings or sign-in. Grant this browser access on the selected host.",
        "Dostęp do rozmów nie obejmuje ustawień dostawców ani logowania. Nadaj tej przeglądarce dostęp na wybranym hoście."));
      const host = providerId, fleet = pairFleet;
      const grant = button(t("Grant provider management", "Nadaj zarządzanie dostawcami"), () => run(() => {
        if (sync.fleet !== fleet || providerId !== host) return;
        return sync.allowFleet({ recipient: fleet.recipient, services: [{ host, service: "manage" }] });
      }));
      grant.className = "primary";
      grant.disabled = offline();
      access.append(grant);
      return;
    }
    message("providerHint", t("Sign-in sessions stay on the selected computer.",
      "Sesje logowania pozostają na wybranym komputerze."));
    providers.hidden = false;
    if (route) {
      const revoke = button(t("Revoke management access", "Odbierz zarządzanie"), () => run(() => sync.revoke(route.id)));
      revoke.className = "plain";
      get("providerRevoke").append(revoke);
    }
    if (route && (online === false || offline())) {
      message("providerStatus", t("Host offline. Start Nostreka AI on this host and check again.",
        "Host jest offline. Uruchom na nim Nostreka AI i sprawdź ponownie."));
      return;
    }
    if (route && sync.routeError) return providerUnavailable();
    const current = panel = Hosts.providerPanel(route?.id, state => {
      if (panel === current && auth?.instanceId === state.instanceId) renderAuth(state);
    }, () => {
      if (panel === current) providerUnavailable();
    });
    readProviders(false);
  }

  function providerUnavailable() {
    closeProviders();
    message("providerStatus", t("Can’t reach provider settings. Check the connection, update Nostreka AI on this host and try again. Shared hosts require the environment owner.",
      "Brak dostępu do ustawień dostawców. Sprawdź połączenie, zaktualizuj Nostreka AI na tym hoście i spróbuj ponownie. Na wspólnym hoście wymagany jest dostęp właściciela środowiska."), true);
  }

  async function readProviders(refresh) {
    const current = panel, readId = ++latestReadId;
    reading = true;
    configureActions(true);
    message("providerStatus", t("Checking…", "Sprawdzam…"));
    try {
      const rows = await current.request("listProviders", { refresh });
      if (panel !== current || auth || readId !== latestReadId) return;
      providerList.replaceChildren(...rows.map(providerItem));
      message("providerStatus", !rows.length ? t("No providers configured.", "Brak skonfigurowanych dostawców.")
        : refresh ? t("Status updated.", "Status odświeżony.") : "");
    } catch {
      if (panel === current && !auth && readId === latestReadId) providerUnavailable();
    } finally {
      if (panel === current && readId === latestReadId) {
        reading = false;
        configureActions();
      }
    }
  }
  refreshProviders.addEventListener("click", () => {
    if (panel) return readProviders(true);
    providerKey = null;
    renderProviders();
  });

  function providerItem(row) {
    const { instanceId, displayName, origin, enabled, installed, status, availability } = row;
    const state = !enabled || status === "disabled" ? "disabled" : !installed ? "missing"
      : row.auth.status === "unauthenticated" ? "login" : availability === "unavailable" ? "unavailable"
      : status === "ready" ? "ready" : status === "warning" ? "warning" : "error";
    const item = element("li");
    const name = element("div");
    name.className = "provider-name";
    name.append(element("strong", displayName));
    if (origin) name.append(element("p", origin));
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
    item.append(name, badge);
    if (enabled && row.auth.canAuthenticate) {
      const login = button(row.auth.status === "authenticated" ? t("Sign in again", "Zaloguj ponownie") :
        t("Sign in", "Zaloguj"), async () => {
        const box = element("div");
        box.className = "auth";
        item.append(box);
        auth = { box, instanceId };
        configureActions();
        await providerAction("provider.auth.subscribe", { instanceId }, false);
      });
      item.append(login);
    }
    if (enabled && row.auth.canLogout) item.append(button(t("Sign out", "Wyloguj"), () =>
      providerAction("provider.auth.logout", { instanceId })));
    item.append(toggle);
    const usage = row.usageLimits;
    if (usage) {
      const limits = element("div");
      limits.className = "limits";
      if (usage.zeroSpendCap) limits.append(element("small", t("Monthly spending limit is $0.", "Miesięczny limit wydatków wynosi 0 USD.")));
      if (usage.needsUsageAccess) limits.append(element("small", t("Allow usage access on this host to see limits.",
        "Zezwól na odczyt zużycia na tym hoście, żeby zobaczyć limity.")));
      if (usage.unavailable) limits.append(element("small", usage.unavailable.reason === "unsupported"
        ? t("This provider doesn’t report usage limits.", "Ten dostawca nie udostępnia limitów zużycia.")
        : t("Couldn’t refresh usage limits. Check again.", "Nie udało się odświeżyć limitów zużycia. Sprawdź ponownie.")));
      for (const { label, usedPercent, exhausted, resetsAt } of usage.windows) {
        const remaining = exhausted ? 0 : Math.round(100 - usedPercent);
        const line = element("div");
        const bar = element("progress");
        bar.max = 100;
        bar.value = remaining;
        bar.setAttribute("aria-label", label);
        const reset = resetsAt && new Date(resetsAt).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
        line.append(element("small", label), bar, element("small", t(remaining + "% left", "Pozostało " + remaining + "%")));
        if (reset) line.append(element("small", t("Resets ", "Odnowienie ") + reset));
        limits.append(line);
      }
      if (limits.childElementCount) item.append(limits);
    }
    return item;
  }

  function configureActions(saving = false) {
    saving ||= reading;
    refreshProviders.disabled = saving || !!auth;
    for (const control of providerList.querySelectorAll("button, input, select")) {
      control.disabled = saving || (!!auth && !auth.box.contains(control));
    }
  }

  async function providerAction(method, input, refresh = true) {
    const current = panel;
    configureActions(true);
    message("providerStatus", "");
    try {
      await current.request(method, input);
      if (current !== panel) return false;
      if (refresh) await readProviders(true);
      return true;
    } catch {
      if (current === panel) {
        if (method === "provider.auth.subscribe") endAuth();
        message("providerStatus", t("Couldn’t complete the action. Check the host and try again.",
          "Nie udało się wykonać tej czynności. Sprawdź host i spróbuj ponownie."), true);
      }
      return false;
    } finally { if (current === panel) configureActions(); }
  }

  function endAuth() {
    auth?.box.remove();
    auth = null;
    configureActions();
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
      if (phase === "failed") message("providerStatus", t("Sign-in failed. Try again.", "Logowanie nie powiodło się. Spróbuj ponownie."), true);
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
    renderProviders();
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
    run(() => Hosts.installLocalHost(), t("Installing Nostreka AI…", "Instaluję Nostreka AI…"),
      t("Couldn’t download or install Nostreka AI. Check your connection and try again.",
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
    const homes = !Hosts.managed && signedIn() && !sync.hasHomePin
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

  let pendingDraft, expandedScope, openTiers;
  async function renderModels(force = false) {
    const access = modelAccess();
    const owner = Hosts.defaultHost();
    const visible = !get("panel-models").hidden;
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
    if (!visible) return;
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
    const key = get("panel-guidance").hidden ? null :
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
      });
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
    if (!get("panel-guidance").hidden) renderGuidance(signedIn() ? pairFleet : null);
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
    renderLibrary();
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
  }
  function show(panel) {
    if (!Object.hasOwn(sections, panel)) panel = "fleet";
    if (location.hash !== "#" + panel) location.hash = panel;
    for (const tab of nav.children) {
      const id = tab.getAttribute("aria-controls");
      get(id).hidden = id !== "panel-" + panel;
      tab.setAttribute("aria-pressed", String(!get(id).hidden));
    }
    get("mobile").value = panel;
    get("account").open = false;
    if (!busy) error = "";
    clearSecrets();
    if (panel === "guidance") libraryTab(false);
    if (panel === "providers") {
      requestedProvider = contextForTab()?.providerEnvironmentId;
      providerId = "";
    }
    if (panel === "computer" || panel === "providers") refreshLocal();
    window.scrollTo(0, 0);
    update();
    if (panel === "fleet") refreshLoad();
  }
  window.addEventListener("nostreka-settings-context", () => show(location.hash.slice(1)));
  function resumePolling() {
    if (controller.signal.aborted) return;
    clearTimeout(timer);
    if (document.hidden) {
      clearSecrets();
      checkController?.abort();
      return;
    }
    if (!get("panel-models").hidden && !modelEditor.disabled) modelKey = null;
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
  window.addEventListener("hashchange", () => {
    const section = location.hash.slice(1);
    if (section !== get("mobile").value) show(section);
    window.scrollTo(0, 0);
  });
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
    closeProviders();
    closeLibrary();
    get("panels").replaceChildren();
    for (const [listener, topic] of observers) Services.obs.removeObserver(listener, topic);
  }, { once: true });
  show(location.hash.slice(1));
  poll();
}, { once: true });

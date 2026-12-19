// SPDX-License-Identifier: MPL-2.0
"use strict";

const Hosts = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
const { sync, statusTopic } = ChromeUtils.importESModule("resource:///modules/NostrekaSync.sys.mjs");

const get = id => document.getElementById(id);
const pl = /^pl\b|-PL$/i.test(navigator.language);
const t = (english, polish) => pl ? polish : english;
const collections = { bookmarks: t("Bookmarks", "Zakładki"), history: t("Browsing history", "Historia przeglądania") };
const serviceNames = {
  host: t("Conversations and agents", "Rozmowy i agenci"), tet: "Tet",
  tools: t("Tools for Tet", "Narzędzia dla Teta"),
  storage: t("Space files", "Pliki Spaces"),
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

window.addEventListener("DOMContentLoaded", () => {
  const controller = new AbortController();
  // SubDialog’s scrollHeight never shrinks after a tall setup step.
  let height;
  const size = new ResizeObserver(([entry]) => {
    const next = Math.ceil(entry.contentRect.height);
    if (height && next !== height) window.resizeBy(0, next - height);
    height = next;
  });
  size.observe(document.querySelector("main"));
  const messages = {
    connecting: "Connecting…",
    offline: "Can’t reach Connect. We’ll retry automatically.",
    unlock: t("Unlock Fleet to resume sync on this computer.", "Odblokuj Fleet, żeby wznowić synchronizację na tym komputerze."),
    locked: "Couldn’t unlock Connect for this profile. Reopen the browser and try again.",
    denied: "Access was removed. Disconnect before signing in again.",
    full: "The shared data is too large for this Connect server.",
    upgrade: "Update Nostreka to sync this account. Your local changes are saved.",
    limited: "Connect reached a limit. Your changes stay on this computer and sync will retry.",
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
      pollError = e.status === 410 ? "This request expired. Cancel and start again."
        : "Couldn’t check Connect. Retrying…";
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

  async function run(action, progress = "Saving…", failure) {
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
        400: "Check the address and try again.",
        401: "Sign in again to continue.",
        403: "Connect denied access. Check this computer’s permissions.",
        409: "Access changed. Check the request and try again.",
        410: "This request expired. Start again.",
        413: messages.full,
        426: messages.upgrade,
        429: "Too many attempts. Please wait before trying again.",
      }[e.status] || "Couldn’t save the change. Check your connection and try again.";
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
    window.arguments[0].open = kind;
    window.close();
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
    if (!name || !server) return message("status", "Enter a computer name and server address.", true);
    run(async () => {
      await sync.begin(server, name, controller.signal);
      if (sync.signIn) openTab("signIn");
    }, "Starting sign-in…");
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
    get("joining").hidden = !joining || (step === "pending" && !!sync.fleet);
    get("linked").hidden = !sync.connected;
    get("next").disabled = sync.status === "locked";
    if (!joining) step = "sign-in";
    get("signIn").hidden = get("openSignIn").hidden = step !== "sign-in";
    get("first").hidden = get("start").hidden = step !== "first";
    get("pending").hidden = step !== "pending";
    message("address", sync.origin || "");
    message("sidebarHint", sync.pendingSidebar && !sync.protectedSidebar
      ? t("Access granted. Open Sync to merge tabs.", "Masz dostęp. Karty scalisz w zakładce Synchronizacja.") : "");
    get("identity").hidden = !sync.canSetupFleet;
    message("ownPhrase", sync.canSetupFleet ? sync.identity.phrase : "");
    message("ownId", sync.canSetupFleet ? sync.identity.id : "");
    get("disconnect").disabled = !sync.canDisconnect;
    const pending = sync.pendingRevocations + sync.services.filter(r => r.pending).length;
    message("revocations", pending ? `Pending revocations (${pending}). Keep the issuing hosts online until cleanup finishes.` : "");
  }

  get("disconnect").addEventListener("click", () => {
    if (window.confirm("Disconnect this computer and remove the operators it approved? Downloaded data stays here.")) {
      run(() => sync.disconnect());
    }
  });

  function fleetHost(id) {
    return sync.fleet?.hosts.find(h => h.id === id);
  }

  function deviceName(id) {
    const name = fleetHost(id)?.name;
    return name ? `${name} · ${id}` : id;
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
    const key = JSON.stringify([fleet?.hosts, options, homeEnvironmentId, fleet?.recipient]);
    if (guidanceKey === key) return;
    guidanceKey = key;
    panel.replaceChildren();
    panel.hidden = true;
    if (!source || !homeEnvironmentId) return;
    const { syncHosts, syncGrants } = options;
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
  }

  let fleetKey;
  const pins = [];
  const scopes = [];
  function renderFleet() {
    const pending = step === "pending" && !!sync.signIn;
    const id = pending ? sync.signIn.id : signedIn() ? sync.identity.id : null;
    const fleet = id && sync.fleet?.recipient === id ? sync.fleet : null;
    renderPairing(fleet);
    renderGuidance(!pending && !get("computers").hidden ? fleet : null);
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
      get("fleet").hidden = !id;
      get("fleetSetup").hidden = get("repeat").hidden = !setup;
      get("fleetLocked").hidden = !!fleet || (setup && !operators.length);
      get("fleetAccess").hidden = !fleet;
      message("unlock", setup ? t("Set up Fleet", "Skonfiguruj Fleet") : t("Unlock Fleet", "Odblokuj Fleet"));
      get("fleetHosts").replaceChildren();
      pins.length = scopes.length = 0;
      for (const { id, services } of operators) {
        const check = element("input");
        const name = element("input");
        check.type = name.type = "text";
        check.autocomplete = name.autocomplete = "off";
        check.spellcheck = false;
        name.maxLength = 60;
        const label = element("label", `Full host ID · ${id.slice(0, 12)}…`);
        label.append(check);
        const title = element("label", "Private host name");
        title.append(name);
        get("fleetHosts").append(label, element("p", services.map(s => serviceNames[s]).join(" · ")), title);
        pins.push({ id, services, check, name });
      }
      get("offers").replaceChildren();
      get("shareSidebar").checked = false;
      message("pendingId", id || "");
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
    if (get("includeSidebar").hidden) get("shareSidebar").checked = false;
    get("unlock").disabled = !id || !!pollError || (setup && !pins.length);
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
    const remember = get("rememberFleet").checked;
    const hosts = [];
    if (setup) {
      if (passphrase.trim().length < 15 || passphrase !== get("repeatPhrase").value) {
        return message("status", "Use matching passphrases of at least 15 characters.", true);
      }
      for (const { id, services, check, name } of pins) {
        if (!check.value && !name.value.trim()) continue;
        if (check.value.trim() !== id || !name.value.trim()) {
          return message("status", "Check the full host ID and enter a private name.", true);
        }
        hosts.push({ id, name: name.value.trim(), services });
      }
      if (!hosts.length) return message("status", "Verify at least one host first.", true);
    }
    clearPassphrase();
    const key = fleetKey;
    run(() => {
      renderFleet();
      if (key !== fleetKey || get("unlock").disabled || sync.fleet) return;
      return setup ? sync.setupFleet(passphrase, hosts, remember) : sync.unlockFleet(passphrase, remember);
    }, setup ? "Setting up Fleet…" : "Unlocking Fleet…", setup ? "Couldn’t set up Fleet. Check your hosts and connection."
      : "Couldn’t unlock Fleet. Check your passphrase and connection.");
  });
  get("fleetAccess").addEventListener("change", renderFleet);
  get("allow").addEventListener("click", () => {
    const key = fleetKey;
    run(() => {
      const selection = renderFleet();
      if (key !== fleetKey || get("allow").disabled) return;
      return sync.allowFleet(selection);
    }, "Allowing access…", "Couldn’t allow access. Check this computer and the selected services.");
  });
  get("lock").addEventListener("click", () => {
    const locking = sync.lockFleet();
    update();
    run(() => locking, t("Locking Fleet…", "Blokuję Fleet…"),
      t("Couldn’t save the lock. Fleet may unlock again after a restart.",
        "Nie udało się zapisać blokady. Po ponownym uruchomieniu Fleet może się odblokować."));
  });

  // Signing in opens a tab and closes this dialog. Resume only the broker's
  // local request. Never reuse a pasted ID, name or choice after locking.
  const pairPanel = get("computerPair");
  let pairFleet, pairId;
  function renderPairing(fleet) {
    const id = fleet && sync.localPair?.id;
    if (pairFleet === fleet && pairId === id) return;
    pairFleet = fleet;
    pairId = id;
    get("ownerInfo").open = false;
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
    get("accessChoices").hidden = !!title;
    get("panels").scrollTop = 0;
    if (!title) return;
    const heading = element("h2", title);
    heading.tabIndex = -1;
    pairPanel.append(heading, element("p", hint));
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
        "Lista hostów się zmieniła. Zablokuj Fleet i odblokuj go ponownie.");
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
        t("Check the local service in Hosts, then return to Devices.",
          "Sprawdź lokalną usługę w zakładce Komputery, potem wróć do Urządzeń."));
      pairPanel.append(button(t("Open Hosts", "Otwórz Komputery"), () => show("hosts")));
      const check = pairActions(t("Check again", "Sprawdź ponownie"), () => run(async () => {
        await refreshLocal();
        if (check.isConnected) pairHere();
      }, t("Checking…", "Sprawdzam…"), pairingFailure));
      return;
    }
    pairPage(t("Add this computer", "Dodaj ten komputer"),
      t("Sign in to the same account in the new tab. Then reopen Fleet → Devices. Nostreka exchanges the IDs locally.",
        "Zaloguj się na to samo konto w nowej karcie. Potem wróć do Fleet → Urządzenia. Nostreka wymieni identyfikatory lokalnie."));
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
    pairPage(t("Open Fleet on the other computer", "Otwórz Fleet na drugim komputerze"),
      t("In Nostreka, sign in to the same account, unlock Fleet and choose Add computer → This computer.",
        "Jeśli masz tam Nostrekę, zaloguj się na to samo konto, odblokuj Fleet i wybierz Dodaj komputer → Ten komputer."));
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
      error = t("This computer is already in Fleet.", "Ten komputer jest już we Fleet.");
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
    pairPanel.append(code, label, element("p", t("Adding a computer grants no access to conversations or tools.",
      "Dodanie komputera nie daje dostępu do rozmów ani narzędzi.")));
    const add = pairActions(t("Add computer", "Dodaj komputer"), () => {
      const privateName = name.value.trim();
      run(async () => {
        if (!privateName || sync.fleet !== fleet || (local && sync.localPair?.id !== id)) return;
        await sync.addFleetHost({ id, name: privateName, services });
        if (controller.signal.aborted) return;
        renderFleet();
        if (pairFleet?.owner !== fleet.owner || pairFleet.recipient !== fleet.recipient || !fleetHost(id)) return;
        pairPage(local ? t("Computer added", "Dodano komputer") :
          t("3 of 3 · Confirm on the other computer", "3 z 3 · Potwierdź na drugim komputerze"),
          local ? t("Return to Fleet to choose access for this computer.", "Wróć do Fleet, żeby nadać temu komputerowi dostęp.")
            : t("Paste the full Owner ID into the terminal and confirm there. Keep your passphrase here.",
              "Wklej cały Owner ID do terminala i tam potwierdź połączenie. Nie wpisuj tam swojej frazy."));
        pairPanel.querySelector("h2").append(" · ", element("bdi", privateName));
        if (!local) ownerFields(pairPanel);
        if (services.includes("tools")) pairPanel.append(element("p",
          t("After connecting tools to Tet, you can sync Rules, Skills and Tasks with Tet home on supported computers.",
            "Po połączeniu narzędzi z Tetem możesz synchronizować Zasady, Umiejętności i Zadania z domem Teta na obsługiwanych komputerach.")));
        pairActions(t("Back to Fleet", "Wróć do Fleet"), () => pairPage(), null);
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
    message("localMatch", local ? "Local pairing phrase · " + local.phrase : "");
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
    }, "Trusting operator…", "Couldn’t trust the operator. Check the request and host connection.");
  });

  function manage(device, summary = element("summary", t("Manage access", "Zarządzaj dostępem"))) {
    const target = deviceName(device.id);
    const panel = element("details");
    panel.dataset.id = device.id;
    panel.append(summary);
    if (!sync.canApprove) return panel;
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
    if (pairFleet && device.sidebar && !device.here && !device.operator && !device.blocked && !sync.protectedSidebar) {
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
    const routes = sync.services.filter(r => r.device === device.id ||
      (device.operator && r.host === device.id && ["tools", "storage"].includes(r.service)));
    for (const route of routes) {
      const peer = deviceName(route.device === device.id ? route.host : route.device);
      const storage = route.service === "storage";
      const name = storage
        ? route.host === device.id ? t(`Space files for ${peer}`, `Pliki Spaces dla ${peer}`)
          : t(`Space files from ${peer}`, `Pliki Spaces z ${peer}`)
        : `${serviceNames[route.service]} · ${peer}`;
      if (route.pending) row(name, t("Revocation pending", "Trwa cofanie dostępu"));
      else row(name, t("Revoke", "Cofnij"), () => {
        const question = storage
          ? t(`Revoke access for ${deviceName(route.device)} to Space files on ${deviceName(route.host)}?`,
            `Cofnąć urządzeniu ${deviceName(route.device)} dostęp do plików Spaces na ${deviceName(route.host)}?`)
          : t(`Revoke ${name} for ${target}? Independent pairings stay connected.`,
            `Cofnąć dostęp do usługi ${name} dla ${target}? Pozostałe połączenia pozostaną aktywne.`);
        if (window.confirm(question)) run(() => sync.revoke(route.id));
      });
    }
    if (device.operator && !device.blocked && fleetHost(device.id)?.services.includes("tools")) {
      for (const home of sync.fleet.hosts) {
        if (home.id === device.id || !home.services.includes("tet") ||
            routes.some(r => r.service === "tools" && r.device === home.id)) continue;
        if (!sync.devices.some(d => d.id === home.id && d.operator && !d.blocked)) continue;
        const selection = { service: "tools", host: device.id, device: home.id };
        if (!sync.canGrantServices([selection])) continue;
        const peer = deviceName(home.id);
        row(`${serviceNames.tools} · ${peer}`, "Grant", () => {
          if (window.confirm(`Allow Tet on ${peer} to start and manage tasks on ${target}?`)) {
            run(() => sync.grant(home.id, selection));
          }
        });
      }
    }
    if (device.operator && !device.blocked && fleetHost(device.id)?.services.includes("storage")) {
      for (const peer of sync.fleet.hosts) {
        if (peer.id === device.id || !peer.services.some(s => ["tet", "host", "tools"].includes(s)) ||
            routes.some(r => r.service === "storage" && r.device === peer.id) ||
            !sync.devices.some(d => d.id === peer.id && d.operator && !d.blocked && !d.pending)) continue;
        const name = deviceName(peer.id);
        row(t(`Space files for ${name}`, `Pliki Spaces dla ${name}`), t("Grant", "Nadaj dostęp"), () => {
          if (window.confirm(t(`Allow ${name} to read and write files in approved Space roots on ${target}?`,
            `Zezwolić komputerowi ${name} na odczyt i zapis plików w zatwierdzonych katalogach głównych Spaces na ${target}?`))) {
            run(() => sync.grant(peer.id, { service: "storage", host: device.id, device: peer.id }));
          }
        });
      }
    }
    if (!device.here) {
      const remove = button("Remove device", () => {
        if (window.confirm(`Remove ${target} and the operators it approved? Downloaded data stays on the device.`)) {
          run(() => sync.remove(device.id));
        }
      });
      remove.disabled = !device.canRemove;
      panel.append(remove);
      if (!device.canRemove) panel.append(element("p", "Keep a working manager and a sidebar reader. Remove readers from a manager with sidebar access."));
    }
    return panel;
  }

  function meter(title, percent) {
    const item = element("span", title);
    const value = element("strong", percent === null ? "—" : percent + "%");
    item.append(value);
    if (percent === null) {
      value.title = t("No reading", "Brak odczytu");
    } else item.style.setProperty("--load", percent + "%");
    return item;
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
    meters.append(meter("CPU", cpuUtilization === null ? null : Math.round(cpuUtilization * 100)),
      meter("RAM", Math.round(100 * (1 - availableMemoryBytes / totalMemoryBytes))));
  }

  let readings = [];
  async function refreshLoad() {
    const fleet = pairFleet;
    const rows = readings;
    if (!fleet || fleet !== sync.fleet || !rows.length || document.hidden || get("computers").hidden ||
        get("accessChoices").hidden || get("refreshLoad").disabled) return;
    get("refreshLoad").disabled = true;
    await Promise.all(rows.map(async row => {
      const sample = await sync.hostLoad(row.route).catch(() => null);
      if (!controller.signal.aborted && fleet === sync.fleet && rows === readings) showReading(row, sample);
    }));
    if (rows === readings) get("refreshLoad").disabled = false;
  }
  get("refreshLoad").addEventListener("click", refreshLoad);

  function hostRow(host, device, open) {
    const row = element("li");
    const summary = element("summary");
    summary.className = "hostSummary";
    const info = element("span");
    const status = element("small");
    const meters = element("span");
    meters.className = "hostReading";
    info.append(element("bdi", host.name), status);
    summary.append(info, meters);
    const access = device ? manage(device, summary) : element("details");
    if (!device) access.append(summary);
    row.append(access);
    const route = sync.services.find(r => r.host === host.id && r.device === pairFleet.recipient &&
      r.service === "host" && !r.pending);
    if (device?.blocked) status.textContent = t("Blocked", "Zablokowano");
    else if (device?.online === false || Services.io.offline || sync.status === "offline") {
      status.textContent = t("Offline · no live reading", "Offline · brak bieżącego odczytu");
    } else if (!route || !device) {
      status.textContent = t("No host access", "Brak dostępu do hosta");
    } else if (sync.routeError || pollError) {
      status.textContent = t("No reading", "Brak pomiaru");
    } else {
      status.textContent = t("Waiting for a reading…", "Czekam na pomiar…");
      readings.push({ route: route.id, status, meters });
    }
    access.dataset.id = host.id;
    access.open = open.has(host.id);
    const id = element("code", host.id);
    id.dir = "ltr";
    summary.after(id);
    return row;
  }

  let devicesKey;
  function renderDevices() {
    const devices = signedIn() ? sync.devices : [];
    const hosts = pairFleet?.hosts.filter(h => h.services.includes("host")) ?? [];
    const key = JSON.stringify([devices, sync.services, sync.sharing, sync.canApprove, pairFleet?.hosts,
      pairFleet?.recipient, sync.routeError, !!pollError, Services.io.offline, sync.status === "offline", sync.protectedSidebar,
      devices.map(d => Object.keys(collections).map(name => sync.access(name, d.id)))]);
    if (key === devicesKey) return;
    devicesKey = key;
    const list = get("devices");
    const open = new Set(Array.from(document.querySelectorAll("#devices details[open], #loadedHosts details[open]"),
      node => node.dataset.id));
    readings = [];
    get("hostResources").hidden = !hosts.length;
    get("loadedHosts").replaceChildren(...hosts.map(h => hostRow(h, devices.find(d => d.id === h.id && d.operator), open)));
    get("refreshLoad").hidden = !readings.length;
    get("refreshLoad").disabled = false;
    refreshLoad();
    list.replaceChildren();
    for (const device of devices) {
      if (hosts.some(h => h.id === device.id)) continue;
      const row = element("li");
      const details = [];
      if (device.here) details.push(t("This computer", "Ten komputer"));
      if (device.operator) {
        details.push("Operator", device.online ? "Online" : "Offline");
      }
      if (device.manager) details.push(t("Manage devices", "Zarządzanie urządzeniami"));
      if (device.sidebar) details.push(t("Sidebar access", "Dostęp do kart"));
      row.append(element("bdi", deviceName(device.id)));
      if (details.length) row.append(element("p", details.join(" · ")));
      if (sync.canApprove) {
        const access = manage(device);
        access.open = open.has(device.id);
        if (access.childElementCount > 1) row.append(access);
      }
      list.append(row);
    }
  }

  function offline() {
    return !!pollError || Services.io.offline || sync.status === "offline";
  }

  function assignmentStep() {
    if (!Hosts.canSwitch) return null;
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
    devices: t("Connect this computer under Devices.", "Połącz ten komputer w zakładce Urządzenia."),
    assignments: t("Check your host assignments under Devices before syncing.", "Przed synchronizacją sprawdź przypisania hostów w Urządzeniach."),
    unavailable: t("Sync is unavailable with the current host configuration.", "Obecna konfiguracja hostów nie pozwala na synchronizację."),
    unlock: t("Unlock Fleet to choose what to sync.", "Odblokuj Fleet, żeby wybrać dane do synchronizacji."),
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
    devices: t("Open Devices", "Otwórz Urządzenia"),
    assignments: t("Show assignments", "Pokaż przypisania"),
    unlock: t("Unlock Fleet", "Odblokuj Fleet"),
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
    message("syncHint", setup ? t("Set up Fleet before syncing tabs.", "Przed synchronizacją kart skonfiguruj Fleet.") : hints[current]);
    const control = get("sidebar");
    control.dataset.step = current;
    control.hidden = !labels[current];
    control.disabled = !["devices", "unlock", "assignments", "pause"].includes(current) && offline();
    control.classList.toggle("primary", current !== "pause");
    message("sidebar", setup ? t("Set up Fleet", "Skonfiguruj Fleet") : labels[current] || "");
    get("syncSettings").hidden = current !== "pause" && current !== "resume";
    const unavailable = [];
    for (const [name, label] of Object.entries(collections)) {
      const { enabled, granted, canGrant } = sync.access(name);
      get(name).checked = enabled;
      get(name).disabled = current !== "pause" || offline() || !sync.fleet || !(granted || canGrant);
      if (current === "pause" && !granted && !canGrant) unavailable.push(label);
    }
    message("grantHint", current !== "pause" ? "" : !sync.fleet
      ? t("Unlock Fleet to manage access.", "Odblokuj Fleet, żeby zarządzać dostępem.")
      : unavailable.length ? unavailable.join(" · ") + " — " + t(
        "On the owner’s computer, enable this data in Sync and grant access under Devices → Manage access.",
        "Na komputerze właściciela włącz te dane w Synchronizacji i nadaj dostęp w Urządzenia → Zarządzaj dostępem.") : "");
  }

  get("sidebar").addEventListener("click", event => {
    // A second click on Allow must never count as a decision to merge.
    const current = event.currentTarget.dataset.step;
    if (event.detail > 1 || current !== syncStep()) return;
    if (["devices", "unlock", "assignments"].includes(current)) {
      show("computers");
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

  if (pl) {
    message("signIn", "Sprawdź serwer i konto w karcie logowania, potem wróć do Fleet → Urządzenia.");
    document.querySelector("nav").setAttribute("aria-label", "Ustawienia połączeń");
    document.querySelector('[aria-controls="computers"]').textContent = "Urządzenia";
    document.querySelector('[aria-controls="sync"]').textContent = "Synchronizacja";
    document.querySelector('[aria-controls="hosts"]').textContent = "Komputery";
    get("local").querySelector("h2").textContent = "Ten komputer";
    get("destinations").querySelector("h2").textContent = "Komputery do rozmów";
    get("destinations").querySelector("p").textContent =
      "Wybierz komputer dla nowych wątków. Dotychczasowe pozostaną na swoich komputerach.";
    message("enableLocal", "Używaj tego komputera do rozmów");
    message("newHost", "Połącz bezpośrednio bez Fleet");
    message("directTitle", "Połącz bezpośrednio bez Fleet");
    message("addComputer", "Dodaj komputer");
    message("resourceTitle", "Hosty");
    message("refreshLoad", "Odśwież");
    message("lock", "Zablokuj Fleet");
    message("rememberTitle", "Odblokowuj Fleet automatycznie na tym komputerze");
    message("rememberHint", "Każdy, kto używa tego profilu, może zarządzać Fleet, dopóki nie wybierzesz „Zablokuj Fleet”.");
    message("ownerTitle", "Owner ID do połączenia przez terminal");
    message("accessTitle", "Dostęp dla tego komputera");
    message("allow", "Zezwól na tym komputerze");
    message("shareTitle", "Zezwól tej przeglądarce na synchronizację");
    message("assignmentTitle", "Przypisania hostów");
    message("shareWarning", "Karty scalisz w zakładce Synchronizacja.");
    message("bookmarksWarning", "Zakładki, foldery i pełne adresy. Zmiany i usunięcia trafią też na pozostałe komputery.");
    message("historyWarning", "Adresy, tytuły stron i godziny wizyt. Wyczyszczenie historii obejmie też pozostałe komputery.");
    message("homeConflict", "Wybierz jeden dom Teta dla wszystkich urządzeń i narzędzi.");
    get("connect").setAttribute("buttonlabelcancel", "Zamknij");
  }
  const providers = get("providers");
  providers.lang = pl ? "pl" : "en";
  message("providerTitle", t("Connect a provider", "Połącz dostawcę"));
  get("providerLogin").append(t("In a terminal on this computer, run ", "W terminalu na tym komputerze uruchom "),
    element("code", "codex login"), t(" and finish signing in.", " i dokończ logowanie."));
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
  let providerRead = 0;
  async function readProviders(refresh) {
    const read = ++providerRead;
    const list = get("providerList");
    list.replaceChildren();
    get("providerLogin").hidden = true;
    get("providerProxy").hidden = true;
    if (!providers.open || providers.hidden) return;
    get("refreshProviders").disabled = true;
    message("providerStatus", t("Checking…", "Sprawdzam…"));
    const rows = await Hosts.broker("localProviders", { refresh }).catch(() => null);
    if (read !== providerRead || controller.signal.aborted || providers.hidden || !providers.open) return;
    get("refreshProviders").disabled = false;
    if (!rows) {
      message("providerStatus", t("Couldn’t check providers. Try again.", "Nie udało się sprawdzić dostawców. Spróbuj ponownie."));
      return;
    }
    const setup = !rows.some(row => row.state === "ready");
    const login = setup && rows.some(row => row.codexLogin);
    const connectionError = setup && rows.some(row => row.origin && row.state !== "disabled");
    get("providerLogin").hidden = !login;
    get("providerProxy").hidden = !connectionError && !login && !!rows.length;
    message("providerProxy", connectionError ?
      t("Check the provider address and connection on this computer, then check again.",
        "Sprawdź adres dostawcy i połączenie na tym komputerze, a potem ponów sprawdzanie.") :
      t("For your own CLIProxyAPI, set model_provider in Codex’s config.toml. Keep credentials on this computer.",
        "Jeśli używasz własnego CLIProxyAPI, ustaw model_provider w pliku config.toml Codexa. Klucze zostaw na tym komputerze."));
    for (const { name, origin, state } of rows) {
      const row = element("li");
      const block = element("div");
      block.append(element("bdi", name || t("Provider", "Dostawca")), " · " + states[state]);
      if (origin) block.append(element("p", origin));
      row.append(block);
      list.append(row);
    }
    message("providerStatus", !rows.length ? t("No providers configured.", "Brak skonfigurowanych dostawców.")
      : refresh ? t("Status updated.", "Status odświeżony.") : "");
  }
  providers.addEventListener("toggle", () => readProviders(false));
  get("refreshProviders").addEventListener("click", () => readProviders(true));

  function renderLocalHost() {
    get("local").hidden = Hosts.managed;
    providers.hidden = Hosts.managed || !Hosts.host.enabled || !Hosts.host.ready;
    if (providers.hidden) providers.open = false;
    if (Hosts.managed) return;
    const { enabled, ready } = Hosts.host;
    const pair = sync.canSetupFleet && sync.localPair;
    get("install").hidden = Hosts.localAvailable;
    message("install", Hosts.localUpgradeRequired || !Hosts.canInstallLocalHost
      ? t("Open installation instructions", "Otwórz instrukcję instalacji")
      : t("Install and enable Nostreka AI", "Zainstaluj i włącz Nostreka AI"));
    message("localUpdate", Hosts.localAvailable && Hosts.localUpdateState
      ? t("Nostreka AI update verified. It will take effect on the next restart.",
        "Aktualizacja Nostreka AI została zweryfikowana. Zacznie działać po ponownym uruchomieniu.") : "");
    get("enableLocal").hidden = !Hosts.localAvailable || enabled;
    get("linkHost").hidden = !enabled || !ready || !signedIn() || !sync.canSetupFleet || !!pair;
    get("localPair").hidden = !pair;
    message("localId", pair?.id || "");
    message("localPhrase", pair?.phrase || "");
    if (!get("localName").value && sync.name && get("localName") !== document.activeElement) {
      get("localName").value = sync.name;
    }
    message("localHint", Hosts.localUpgradeRequired
      ? t("Update the local Nostreka AI host once from the terminal. Open the instructions to continue.", "Zaktualizuj lokalny host Nostreka AI z terminala. Otwórz instrukcję, żeby przejść przez tę jednorazową zmianę.")
      : !Hosts.localAvailable ? ""
      : !enabled ? t("Enable Nostreka AI to run conversations and agents here.", "Włącz Nostreka AI, żeby prowadzić tu rozmowy i uruchamiać agentów.")
      : !ready ? t("Waiting for the local host. Check its status below.", "Czekam na połączenie. Sprawdź stan poniżej.")
      : sync.fleet ? t("In Devices, choose Add computer → This computer.", "W zakładce Urządzenia wybierz Dodaj komputer → Ten komputer.")
      : !signedIn() && !sync.signIn ? t("Sign in under Devices to link this host with Connect.", "Aby połączyć ten komputer z Connect, zaloguj się w zakładce Urządzenia.")
      : !sync.canSetupFleet ? t("Unlock Fleet under Devices to add this computer.", "Odblokuj Fleet w zakładce Urządzenia, żeby dodać ten komputer.")
      : pair ? "" : t("Link your local host to Connect, then verify it in Devices.", "Połącz ten komputer z Connect i zweryfikuj go w zakładce Urządzenia."));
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
  get("link").addEventListener("click", () => {
    const name = get("localName").value.trim();
    if (!name) return get("localName").focus();
    const hostOnly = get("hostOnly").checked;
    run(async () => {
      await sync.startLocalPair(name, hostOnly);
      if (sync.localPair) openTab("localPair");
    }, "Starting host pairing…", "Couldn’t start pairing. Check that the host is online and isn’t already linked.");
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
    get("destinations").hidden = !get("servers").childElementCount && !homes.length;
    const key = JSON.stringify([homes, sync.tetRouteId, homes.map(r => deviceName(r.host))]);
    if (key !== homesKey) {
      homesKey = key;
      const pick = get("home");
      pick.replaceChildren(option("Choose a Tet home…", ""), ...homes.map(r => option(deviceName(r.host), r.id)));
      pick.value = sync.tetRouteId || "";
    }
    get("chooseHome").disabled = !get("home").value || get("home").value === sync.tetRouteId;
  }
  get("home").addEventListener("change", renderHomes);
  get("chooseHome").addEventListener("click", () => {
    const id = get("home").value;
    run(() => sync.chooseHome(id));
  });

  function renderServers() {
    const list = get("servers");
    list.replaceChildren();
    for (const owner of Hosts.allHosts()) {
      const route = owner.routeId && sync.services.find(r => r.id === owner.routeId && !r.pending &&
        r.device === sync.identity?.id && r.service === "host");
      if (owner.routeId && !fleetHost(route?.host)?.services.includes("host")) continue;
      const row = element("li");
      const block = element("div");
      const label = element("label");
      const radio = element("input");
      radio.type = "radio";
      radio.name = "defaultHost";
      radio.checked = owner === Hosts.defaultHost();
      radio.addEventListener("change", () => Hosts.selectHost(owner));
      label.append(radio, element("bdi", route ? deviceName(route.host) : owner.name));
      const description = owner.setup || (owner.denied
        ? (Hosts.managed || owner.account || owner.routeId ? "Access denied" : "Pair again")
        : owner.ready ? "Online" : "Offline");
      const source = owner.routeId ? " · Connect" : owner !== Hosts.host ? " · " + owner.origin : "";
      block.append(label, element("p", description + source));
      if (owner !== Hosts.host && owner.ready && radio.checked && owner.projects.size > 1) {
        const pick = element("select");
        pick.setAttribute("aria-label", "Project for new conversations");
        const current = Hosts.projectFor(owner);
        if (!current) pick.append(option("Choose a project…", ""));
        for (const p of owner.projects.values()) {
          if (p.archivedAt) continue;
          const item = option(p.title, p.id);
          item.selected = p.id === current?.id;
          pick.append(item);
        }
        pick.addEventListener("change", () => Hosts.selectHost(owner, pick.value));
        block.append(pick);
      }
      row.append(block);
      if (owner.setup) row.append(button("Check again", () => Hosts.connect(owner)));
      if (!Hosts.managed && owner !== Hosts.host && !owner.routeId) {
        row.append(button("Forget", () => {
          if (window.confirm(`Forget ${owner.name} on this computer? Its conversations and running agents stay on that host.`)) {
            run(() => Hosts.removeHost(owner), "Removing host…", "Couldn’t remove the saved host.");
          }
        }));
      }
      list.append(row);
    }
    get("destinations").hidden = !list.childElementCount && get("homeChoice").hidden;
  }

  function pairing(visible) {
    get("pairHost").hidden = !visible;
    get("newHost").hidden = visible || Hosts.managed;
    get("credential").value = "";
    if (visible) get("endpoint").focus();
  }
  get("newHost").addEventListener("click", () => pairing(true));
  get("cancelHost").addEventListener("click", () => pairing(false));
  get("pairNow").addEventListener("click", () => {
    const key = get("credential").value.trim();
    const address = get("endpoint").value.trim();
    if (!key || !address) return message("status", "Enter the HTTPS address and pairing key.", true);
    run(async () => {
      try {
        await Hosts.addHost(address, get("hostName").value, key);
        pairing(false);
        get("endpoint").value = get("hostName").value = "";
      } catch (e) {
        error = e.status === 401 || e.status === 403 ? "The host declined this key. Request a new one."
          : "Couldn’t connect. Check the HTTPS address, key and host permissions.";
      }
    }, "Checking host…");
  });
  get("credential").addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      get("pairNow").click();
    }
  });

  function update() {
    renderEnrollment();
    renderFleet();
    renderRequests();
    renderDevices();
    renderAssignments();
    renderSync();
    renderLocalHost();
    renderHomes();
    const warning = error || pollError || (sync.pairingError || sync.routeError
      ? "A host couldn’t connect. Check its address and access in Connect." : "");
    if (!busy) message("status", warning || messages[sync.status] || "", !!warning);
  }
  function refreshHosts() {
    renderServers();
    renderLocalHost();
    renderRequests();
  }
  function show(panel) {
    if (busy) return;
    for (const tab of document.querySelectorAll("nav button")) {
      const id = tab.getAttribute("aria-controls");
      get(id).hidden = id !== panel;
      tab.setAttribute("aria-pressed", String(id === panel));
    }
    error = "";
    if (panel !== "computers") clearPassphrase();
    if (panel === "hosts") refreshLocal();
    get("panels").scrollTop = 0;
    update();
    if (panel === "computers") refreshLoad();
  }
  for (const tab of document.querySelectorAll("nav button")) {
    tab.addEventListener("click", () => show(tab.getAttribute("aria-controls")));
  }
  Services.obs.addObserver(refreshHosts, Hosts.hostsTopic);
  Services.obs.addObserver(update, statusTopic);
  function resumePolling() {
    clearTimeout(timer);
    if (!document.hidden) {
      update();
      poll();
    }
  }
  document.addEventListener("visibilitychange", resumePolling);
  window.addEventListener("online", resumePolling);
  window.addEventListener("offline", resumePolling);
  window.addEventListener("unload", () => {
    clearPassphrase();
    size.disconnect();
    clearTimeout(timer);
    checkController?.abort();
    controller.abort();
    Services.obs.removeObserver(refreshHosts, Hosts.hostsTopic);
    Services.obs.removeObserver(update, statusTopic);
  }, { once: true });
  pairing(false);
  show(window.arguments[0].hosts ? "hosts" : "computers");
  if (window.arguments[0].providers && !providers.hidden) {
    providers.open = true;
    get("providerTitle").focus();
  }
  poll();
}, { once: true });

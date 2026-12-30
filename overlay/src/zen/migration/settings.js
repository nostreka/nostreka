// SPDX-License-Identifier: MPL-2.0
// Nostreka's sections of about:preferences. The page decides which one is visible.
import { addonText, computerSettings } from "./computer-settings.js";
import { askedWords, suggestPhrase } from "./fleet-words.mjs";
import { showNotifications } from "./notifications.js";
import { passphraseField, phoneBiometryLabel, phraseUnchecked, qrSvg } from "./ui.js";

const { phrase } = ChromeUtils.importESModule("resource:///modules/NostrekaConnect.sys.mjs");
const { guidanceAccess, manageGuidance } = ChromeUtils.importESModule("resource:///modules/NostrekaGuidance.sys.mjs");
const Nostreka = ChromeUtils.importESModule("resource:///modules/Nostreka.sys.mjs");
const { agentTabsAllowed, setAgentTabsAllowed } = ChromeUtils.importESModule("resource:///modules/NostrekaBrowser.sys.mjs");
const win = () => window.browsingContext.topChromeWindow;
const contextForTab = () => Nostreka.settingsContext(window.browsingContext.embedderElement);

const Hosts = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
const { sync, statusTopic, guidanceRevokedTopic } = ChromeUtils.importESModule("resource:///modules/NostrekaSync.sys.mjs");

const get = id => document.getElementById(id);
const { locale, t } = ChromeUtils.importESModule("resource:///modules/NostrekaLanguage.sys.mjs");
const collections = {
  bookmarks: t("Bookmarks", "Zakładki"), history: t("Browsing history", "Historia przeglądania"),
  settings: t("Settings", "Ustawienia"),
};
const syncChoices = { tabs: t("Tabs", "Karty"), ...collections };
const serviceNames = {
  host: t("Threads and agents", "Wątki i agenci"), tet: "Tet",
  tools: t("Tools for Tet", "Narzędzia dla Teta"),
  browser: t("Remote browser", "Zdalna przeglądarka"),
  storage: t("Space files", "Pliki Spaces"),
  peer: t("Links between computers", "Połączenia między komputerami"),
  manage: t("Computer management", "Zarządzanie komputerem"),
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
  tet: "Tet",
  integrations: t("Integrations & tools", "Integracje i narzędzia"),
  fleet: t("Fleet", "Flota"),
  providers: t("Providers", "Dostawcy"),
  usage: t("Limits & usage", "Limity i zużycie"),
  models: t("Models (Auto)", "Modele (Auto)"),
  guidance: t("Rules & Skills", "Zasady i umiejętności"),
  autonomy: t("Agent autonomy", "Samodzielność agentów"),
  scheduled: t("Scheduled tasks", "Zaplanowane zadania"),
  dictation: t("Dictation", "Dyktowanie"),
  storage: t("Threads & storage", "Wątki i miejsce na dysku"),
  computer: t("This computer & Sync", "Ten komputer i Sync"),
};
// What a section applies to. It stands under the title.
const chosen = t("Applies to the computer you choose.", "Dotyczy wybranego komputera.");
const scopes = {
  tet: t("Applies to Tet on all your computers.", "Dotyczy Teta na wszystkich Twoich komputerach."),
  integrations: t("For Tet on all your computers, for agents on the computer you choose.",
    "Dla Teta na wszystkich Twoich komputerach, dla agentów na wybranym."),
  fleet: t("Applies to all your computers and sessions.", "Dotyczy wszystkich Twoich komputerów i sesji."),
  providers: t("Applies to the computer you choose. Each one signs in separately.",
    "Dotyczy wybranego komputera. Każdy loguje się osobno."),
  usage: t("Limits from all your computers, usage from the one you choose.",
    "Limity ze wszystkich Twoich komputerów, zużycie z wybranego."),
  models: t("Applies to all your computers, except those with their own choice.",
    "Dotyczy wszystkich Twoich komputerów oprócz tych z własnym wyborem."),
  guidance: t("Applies to Tet and the computers that sync with it.", "Dotyczy Teta i komputerów, które się z nim synchronizują."),
  autonomy: t("Applies to all your computers.", "Dotyczy wszystkich Twoich komputerów."),
  scheduled: t("Tasks from all your computers.", "Zadania ze wszystkich Twoich komputerów."),
  dictation: t("Applies to the computer you choose. The microphone applies to this browser.",
    "Dotyczy wybranego komputera. Mikrofon dotyczy tej przeglądarki."),
  storage: chosen,
  computer: t("Applies to this computer and this browser.", "Dotyczy tego komputera i tej przeglądarki."),
};
export const viewOf = id => "pane" + id[0].toUpperCase() + id.slice(1);

export function start(mark) {
  const controller = new AbortController();
  const panels = Object.keys(sections).map(id => get("panel-" + id));
  for (const [id, label] of Object.entries(sections)) {
    const title = get("panel-" + id).querySelector("h1");
    title.textContent = label;
    const scope = element("div");
    scope.className = "scope";
    // A search for "computer" should find settings, not every section by this line.
    scope.dataset.hiddenFromSearch = true;
    scope.append(element("p", scopes[id]));
    (title.closest("header") ?? title).after(scope);
  }
  // The page hides whatever it does not know among its sections, so these two live elsewhere.
  document.body.append(get("confirmAccess"));
  panels[0].prepend(get("status"));
  get("confirmAccess").hidden = get("status").hidden = false;
  for (const root of [...panels, get("confirmAccess")]) {
    root.lang = locale;
    for (const node of root.querySelectorAll("[data-pl]")) node.textContent = t(node.textContent, node.dataset.pl);
  }
  showNotifications(get("notifications"));
  // The open section. Search results keep the last one, and a browser section leaves none.
  let shown, searching = false;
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
    failed: t("Something went wrong with Connect. We’ll keep trying.", "Coś poszło nie tak z Connect. Będziemy próbować dalej."),
    limited: t("Connect reached a limit. Your changes stay on this computer and sync will retry.", "Osiągnięto limit Connect. Zmiany pozostaną na tym komputerze do kolejnej próby synchronizacji."),
  };
  let step = "sign-in";
  let busy = false;
  function setBusy(value) {
    busy = value;
    for (const panel of panels) panel.inert = value;
  }
  let error = "";
  let done = "";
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
  const confirmPhrase = passphraseField({ submit: () => get("confirm").click() });
  get("confirmField").append(confirmPhrase.node);
  let confirmation, confirmRemember = false;
  async function askPassphrase(remember = false) {
    confirmPhrase.show(await sync.phraseKind());
    if (controller.signal.aborted) return "";
    confirmRemember = remember;
    message("confirmStatus", "");
    confirmation = Promise.withResolvers();
    confirming.showModal();
    confirmPhrase.focus();
    return confirmation.promise;
  }
  confirming.addEventListener("close", () => {
    confirmRemember = false;
    confirmPhrase.clear();
    confirmation?.resolve(confirming.returnValue);
    confirming.returnValue = "";
  });
  get("cancelConfirm").addEventListener("click", () => confirming.close());
  get("confirmForm").addEventListener("submit", async event => {
    event.preventDefault();
    const confirm = get("confirm");
    if (confirm.disabled) return;
    if (confirmPhrase.problem) {
      message("confirmStatus", confirmPhrase.problem, true);
      return confirmPhrase.focus();
    }
    const changed = sync.passphraseChanged;
    confirm.disabled = true;
    message("confirmStatus", t("Checking…", "Sprawdzam…"));
    try {
      await sync.confirmFleet(confirmPhrase.value, { remember: confirmRemember });
      confirming.close("confirmed");
    } catch (e) {
      if (e.code === "fleet-changed") return confirming.close("changed");
      message("confirmStatus", await phraseProblem(e, confirmPhrase, changed), true);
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
      const answer = await askPassphrase(!!e.remember);
      // Another computer changed what this choice was about. Show that before applying anything.
      if (answer === "changed") throw Object.assign(new Error(), { status: 409 });
      return answer === "confirmed" ? action() : false;
    }
  }

  async function run(action, progress = t("Saving…", "Zapisuję…"), failure) {
    if (busy) return;
    clearTimeout(timer);
    setBusy(true);
    error = done = pollError = "";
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

  function openTab(kind, ids) {
    if (controller.signal.aborted) return;
    Nostreka.openSettingsLink(win(), kind, ids);
  }
  for (const id of ["manageDevices", "blockAccount"]) get(id).addEventListener("click", () => openTab("devices"));

  const origin = Services.prefs.getStringPref("nostreka.connect.origin", "").trim() || "https://ai.nos.re";
  const system = Services.appinfo.OS === "Darwin" ? "macOS" : "Linux";
  const hostname = Services.dns.myHostName.split(".")[0].slice(0, 60);
  get("name").value = hostname && hostname !== "localhost" ? hostname : system;
  message("defaultOrigin", origin);
  get("custom").addEventListener("toggle", () => {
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
    if (step === "first" && sync.signIn && !pollError) return sync.start();
  }));

  function renderEnrollment() {
    const joining = sync.signIn;
    const flowAlone = !get("fleetFlow").hidden || (newFleet.flow !== "setup" && !!newFleet.page && newFleet.page !== "unsure");
    get("setup").hidden = !!joining || sync.connected;
    get("joining").hidden = !joining || flowAlone;
    get("pending").hidden = step !== "pending" || !!sync.fleet;
    get("linked").hidden = !sync.fleet && !sync.connected;
    get("lock").hidden = !sync.fleet && !sync.localUnlocked;
    get("disconnect").hidden = !sync.connected;
    get("changeServer").hidden = !sync.canLeave;
    renderLeftServers();
    if (get("linked").hidden) get("account").open = false;
    get("next").disabled = sync.status === "locked";
    if (!joining) step = "sign-in";
    get("signIn").hidden = get("openSignIn").hidden = step !== "sign-in";
    get("first").hidden = get("start").hidden = step !== "first";
    const server = sync.origin ? new URL(sync.origin).host : "Connect";
    message("address", server);
    message("blockAccount", server);
    get("manageDevices").hidden = !sync.connected;
    const owner = sync.fleet?.owner || (sync.canSetupFleet && sync.identity.id);
    get("identity").hidden = !owner;
    message("ownPhrase", owner ? phrase(owner) : "");
    message("ownId", get("identity").hidden ? "" : owner);
    get("disconnect").disabled = !sync.canDisconnect;
    const pending = sync.fleet && sync.pendingRevocations + sync.services.filter(r => r.pending).length;
    message("revocations", pending ? t(`Pending revocations (${pending}). Keep the computers that issued it online until cleanup finishes.`,
      `Trwa cofanie dostępu (${pending}). Pozostaw komputery, które go przyznały, online do zakończenia operacji.`) : "");
  }

  let shownServers = "";
  function renderLeftServers() {
    const servers = sync.connected ? [] : sync.leftServers;
    if (shownServers === String(servers)) return;
    shownServers = String(servers);
    const box = get("leftServers");
    box.hidden = !servers.length;
    box.replaceChildren(...servers.map(server => {
      const { host } = new URL(server);
      return line(element("p", t(`Your access on ${host} is saved on this computer.`, `Twój dostęp na ${host} jest zapisany na tym komputerze.`)),
        button(t(`Return to ${host}`, `Wróć do ${host}`), () => {
          checkController?.abort();
          run(() => sync.returnTo(server));
        }));
    }));
  }

  // Leaving can be undone with one click, so it needs no confirmation.
  get("changeServer").addEventListener("click", () => run(async () => {
    await sync.leave();
    get("custom").open = true;
  }));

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

  const unlockPhrase = passphraseField({ submit: () => get("unlock").click() });
  get("unlockField").append(unlockPhrase.node);
  const reminder = passphraseField({ submit: () => get("checkPhrase").click() });
  get("reminderField").append(reminder.node);

  // Older Fleets and people's own passphrases have one field, so start with it while Connect answers.
  async function showPhraseFields(field) {
    field.show();
    const kind = await sync.phraseKind();
    if (kind === field.kind || !field.empty) return;
    const focused = field.node.contains(document.activeElement);
    field.show(kind);
    if (focused) field.focus();
  }

  // Why the passphrase was not accepted. When another device has just changed it, the texts on the page
  // say so instead, and the fields follow the new kind.
  async function phraseProblem(e, field, changed) {
    if (e.status !== 403 || e.code === "unauthorized") return phraseUnchecked;
    if (!!changed === !!sync.passphraseChanged) return field.wrong;
    update();
    field.clear();
    await showPhraseFields(field);
    return "";
  }

  function renderPhraseHints() {
    const changed = sync.passphraseChanged && t("The passphrase was changed on another device. Enter the new one.",
      "Fraza została zmieniona na innym urządzeniu. Wpisz nową.");
    message("confirmHint", (changed || t("Enter your Fleet passphrase.", "Wpisz frazę Floty.")) + " " +
      t("We won’t ask again for the next 30 minutes.", "Przez kolejne 30 minut nie zapytamy o nią ponownie."));
    message("unlockHint", changed || (sync.passphraseUnsure
      ? t("We don’t know if the passphrase changed. Enter the new one. If it doesn’t match, enter the previous one.",
        "Nie wiadomo, czy fraza się zmieniła. Wpisz nową. Jeśli nie pasuje, wpisz poprzednią.")
      : t("Unlock to see computer names, roles and sessions.", "Odblokuj Flotę, aby zobaczyć nazwy komputerów, role i sesje.")));
    const tabs = !changed && sync.tabsNeedPhrase;
    message("reminderTitle", changed ? t("Fleet passphrase was changed", "Fraza Floty została zmieniona")
      : tabs ? t("Let agents use the tabs you share", "Pozwól agentom korzystać z udostępnionych kart")
      : t("Check your Fleet passphrase", "Sprawdź frazę Floty"));
    message("reminderHint", changed ? t("Enter the new one.", "Wpisz nową.") : tabs ? t(
      "Enter your Fleet passphrase once. Your computers will then accept tabs from this browser.",
      "Wpisz raz frazę Floty. Twoje komputery zaczną wtedy przyjmować karty z tej przeglądarki.") : t("Enter it from your saved copy. You need it to add a new device.",
      "Wpisz ją ze swojego zapisu. Bez niej nie dodasz nowego urządzenia."));
    get("dismissPhrase").hidden = !!changed || tabs;
    if (get("currentHint")) message("currentHint", changed || "");
  }

  // The passphrase of a Fleet that does not exist yet, or the next one of the open Fleet. The suggested words
  // stay the same until it is set, because the person may have written them down already.
  const newFleet = { page: "", words: "", own: "", hosts: [], flow: "setup", leak: false };
  function forgetNewFleet() {
    Object.assign(newFleet, { page: "", words: "", own: "", hosts: [], flow: "setup", leak: false });
    const root = get("fleetPhrase");
    root.className = "";
    root.hidden = true;
    root.replaceChildren();
  }
  function showNewFleet(page) {
    newFleet.page = page;
    const root = get("fleetPhrase");
    root.hidden = !page;
    const { flow: kindFlow } = newFleet;
    const change = kindFlow === "change", fresh = kindFlow === "fresh";
    if (kindFlow === "setup") get("fleetSetup").hidden = get("fleetLocked").hidden = !!page;
    // Changing the passphrase or starting a new Fleet takes the whole page. An unknown result leaves the rest of Fleet in reach.
    root.className = kindFlow !== "setup" && page !== "unsure" ? "alone" : "";
    if (!page) return root.replaceChildren();
    const wrong = element("p");
    wrong.className = "error";
    wrong.role = "alert";
    const say = text => { wrong.textContent = text; };
    const plain = (label, action) => Object.assign(button(label, action), { className: "plain" });
    const actions = (...items) => {
      const row = element("div");
      row.className = "actions";
      row.append(...items);
      return row;
    };
    const cancel = () => plain(t("Cancel", "Anuluj"), () => {
      const wasFresh = newFleet.flow === "fresh";
      forgetNewFleet();
      if (wasFresh && sync.freshSignIn) run(() => sync.cancelFreshFleet());
      else update();
      if (!wasFresh) get("changePhrase").focus();
    });
    const box = element("div");
    if (page === "unsure") {
      box.className = "note";
      const check = button(t("Check", "Sprawdź"), checkChange);
      check.className = "primary";
      box.append(element("h2", t("We don’t know if the passphrase changed", "Nie wiadomo, czy fraza się zmieniła")),
        element("p", t("The connection dropped. Keep both passphrases until you’ve checked.",
          "Połączenie zostało przerwane. Zachowaj obie frazy, dopóki tego nie sprawdzisz.")), actions(check));
      return root.replaceChildren(box);
    }
    box.className = "box";
    if (page === "current") {
      const current = passphraseField({ submit: checkCurrent, title: t("Current passphrase", "Obecna fraza") });
      const next = button(t("Continue", "Dalej"), checkCurrent);
      next.className = "primary";
      const hint = element("p");
      hint.id = "currentHint";
      const missingBtn = plain(t("I don’t have it", "Nie mam jej"), () => {
        forgetNewFleet();
        openFlow("lostphrase", { from: "" });
      });
      box.append(element("h2", t("Change passphrase", "Zmień frazę")), hint, current.node, wrong, actions(next, missingBtn, cancel()));
      const leakNote = element("p", t("If someone knows your passphrase, changing it isn’t enough.",
        "Jeśli ktoś zna Twoją frazę, zmiana nie wystarczy.") + " ");
      leakNote.append(plain(t("Start a new Fleet", "Załóż nową Flotę"), () => {
        forgetNewFleet();
        openFlow("fresh", { from: "", leak: true });
      }));
      root.replaceChildren(box, leakNote);
      renderPhraseHints();
      showPhraseFields(current);
      return current.focus();
      async function checkCurrent() {
        if (await checkPhrase(current, next, say) && current.node.isConnected) showNewFleet("save");
        else if (current.node.isConnected) current.focus();
      }
    }
    newFleet.words ||= suggestPhrase();
    const { words, own } = newFleet;
    const steps = element("p");
    steps.className = "steps";
    if (kindFlow === "setup") steps.append(element("span", "✓ " + t("Computers", "Komputery")), element("strong", t("Passphrase", "Fraza")),
      element("span", t("Done", "Gotowe")));
    root.replaceChildren(steps, box);
    if (page === "save") {
      newFleet.own = "";
      const list = element("ol");
      list.className = "new-phrase";
      list.translate = false;
      list.append(...words.split(" ").map(word => element("li", word)));
      const copy = button(t("Copy", "Kopiuj"), () => {
        const clipboard = Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper);
        // Keep it out of the clipboard history of the system.
        clipboard.copyString(words, window.browsingContext.currentWindowContext, Ci.nsIClipboardHelper.Sensitive);
        copy.textContent = t("Copied", "Skopiowano");
      });
      const next = button(t("I’ve saved it", "Mam ją zapisaną"), () => showNewFleet("check"));
      next.className = "primary";
      const title = element("h2", kindFlow === "setup" ? t("Save your Fleet passphrase", "Zapisz frazę Floty")
        : t("Save your new passphrase", "Zapisz nową frazę"));
      title.tabIndex = -1;
      box.append(title,
        element("p", t("You’ll need it to open Fleet on a new device. We can’t recover it.",
          "Otworzysz nią Flotę na nowym urządzeniu. Nie możemy jej odzyskać.")),
        list, actions(copy, button(t("Print", "Drukuj"), () => window.print()),
          plain(t("Use your own", "Użyj własnej"), () => showNewFleet("own"))),
        element("p", t("Don’t keep it only on this computer.", "Nie trzymaj jej tylko na tym komputerze.")),
        actions(next, ...kindFlow === "setup" ? [] : [cancel()]));
      return title.focus();
    }
    const accept = button("", submit);
    accept.className = "primary";
    const field = passphraseField({ submit });
    if (page === "own") {
      accept.textContent = t("Continue", "Dalej");
      box.append(element("h2", t("Your own passphrase", "Własna fraza")),
        element("p", t("At least 15 characters. Don’t reuse a password.", "Co najmniej 15 znaków. Nie używaj hasła z innego miejsca.")),
        field.node, wrong, actions(accept, plain(t("Use six words", "Użyj sześciu słów"), () => showNewFleet("save"))));
    } else {
      // A mistake in the copy of a changed passphrase would lock people out of a Fleet they already use.
      const asked = own ? undefined : change ? words.split(" ").map((_, i) => i) : askedWords();
      if (asked) field.show("words", asked);
      accept.textContent = change ? t("Change passphrase", "Zmień frazę")
        : fresh ? t("Start a new Fleet", "Załóż nową Flotę") : t("Create Fleet", "Załóż Flotę");
      const remember = element("label");
      remember.className = "choice";
      const check = element("input");
      check.type = "checkbox";
      check.checked = get("rememberFleet").checked;
      check.addEventListener("change", () => { get("rememberFleet").checked = check.checked; });
      const text = element("span", t("Unlock Fleet automatically on this computer", "Odblokowuj Flotę automatycznie na tym komputerze"));
      text.append(element("small", t("Anyone using this profile will have access.", "Dostęp będzie miał każdy, kto używa tego profilu.")));
      remember.append(check, text);
      box.append(element("h2", own ? t("Repeat your passphrase", "Powtórz frazę") : t("Check your copy", "Sprawdź zapis")),
        element("p", own ? t("Enter it from your saved copy.", "Wpisz ją ze swojego zapisu.")
          : change ? t("Enter all six words from your saved copy.", "Wpisz wszystkie sześć słów ze swojego zapisu.")
          : t("Enter two words from your saved copy.", "Wpisz dwa słowa ze swojego zapisu.")),
        field.node, wrong, ...kindFlow === "setup" ? [remember] : [], actions(accept, plain(own ? t("Back", "Wróć") : t("Show passphrase", "Pokaż frazę"),
          () => showNewFleet(own ? "own" : "save"))));
      field.expected = own || asked.map(i => words.split(" ")[i]).join(" ");
    }
    field.focus();
    function submit() {
      say(field.problem);
      if (field.problem) return field.focus();
      const { value } = field;
      if (page === "own") {
        const missing = 15 - value.trim().length;
        if (missing > 0) {
          say(t(`Too short. Characters missing: ${missing}.`, `Za krótka. Brakujące znaki: ${missing}.`));
          return field.focus();
        }
        newFleet.own = value;
        return showNewFleet("check");
      }
      if (value !== field.expected) {
        say(field.wrong);
        return field.focus();
      }
      const kind = own ? "own" : "words";
      if (change) changePhrase(own || words, value, kind);
      else if (fresh) startFreshFleet(own || words, kind);
      else createFleet(own || words, kind);
    }
  }

  const unchanged = t("The passphrase didn’t change. The previous one still works.",
    "Fraza się nie zmieniła. Nadal działa poprzednia.");
  function changeResult(result) {
    if (result === "changed") {
      forgetNewFleet();
      done = t("Passphrase changed. Your other devices will ask for the new one.",
        "Fraza zmieniona. Pozostałe urządzenia poproszą o nową.");
    } else if (result === "unchanged") {
      error = unchanged;
      // The person can try again with the passphrase they have just saved.
      if (newFleet.page === "unsure") newFleet.words ? showNewFleet("check") : forgetNewFleet();
    } else {
      newFleet.flow = "change";
      showNewFleet("unsure");
    }
  }
  async function changePhrase(passphrase, repeated, kind) {
    await run(async () => changeResult(await sync.changeFleetPassphrase(passphrase, repeated, kind)),
      t("Changing the passphrase…", "Zmieniam frazę…"), e => e.status === 409
        ? t("Fleet changed on another device. Try again.", "Flota zmieniła się na innym urządzeniu. Spróbuj ponownie.")
        : t("Couldn’t confirm the change. Keep both passphrases.", "Nie udało się potwierdzić zmiany. Zachowaj obie frazy."));
    focusChange();
  }
  async function checkChange() {
    await run(async () => {
      const result = await sync.checkFleetPassphraseChange();
      if (result === "unsure") error = phraseUnchecked;
      else changeResult(result);
    }, t("Checking…", "Sprawdzam…"), e => {
      if (e.status !== 409) return phraseUnchecked;
      forgetNewFleet();
      return t("The passphrase was changed on another device.", "Fraza została zmieniona na innym urządzeniu.");
    });
    focusChange();
  }
  // The page is inert while a choice is being saved, so focus returns only afterwards.
  function focusChange() {
    (get("fleetPhrase").querySelector("input, .primary") ?? get("changePhrase"))?.focus();
  }
  get("changePhrase").addEventListener("click", () => {
    error = done = "";
    newFleet.flow = "change";
    showNewFleet("current");
    update();
  });

  async function checkPhrase(field, accept, say) {
    if (accept.disabled) return false;
    say(field.problem);
    if (field.problem) return false;
    const changed = sync.passphraseChanged;
    accept.disabled = field.disabled = true;
    try {
      // Another computer's change of Fleet does not matter here. The passphrase opened it.
      await sync.confirmFleet(field.value).catch(e => { if (e.code !== "fleet-changed") throw e; });
      return true;
    } catch (e) {
      say(await phraseProblem(e, field, changed));
      return false;
    } finally {
      accept.disabled = field.disabled = false;
    }
  }

  function createFleet(passphrase, kind) {
    const key = fleetKey, { hosts } = newFleet;
    return run(async () => {
      renderFleet();
      if (key !== fleetKey || pollError || sync.fleet) return;
      const remember = get("rememberFleet").checked;
      await sync.setupFleet(passphrase, hosts, remember, kind);
      forgetNewFleet();
      done = t("Fleet is ready.", "Flota gotowa.");
      if (remember && sync.moving) error = stillMoving;
    }, t("Setting up Fleet…", "Konfiguruję Flotę…"), e => unlockProblem(e) ??
      t("Couldn’t set up Fleet. Check your computers and connection.", "Nie udało się skonfigurować Floty. Sprawdź komputery i połączenie."));
  }

  const stillMoving = t("Fleet is open, but this computer isn’t fully set up yet. If you restart it now, we’ll ask for the passphrase again.",
    "Flota jest otwarta, ale konfiguracja tego komputera jeszcze trwa. Jeśli teraz uruchomisz przeglądarkę ponownie, zapytamy o frazę jeszcze raz.");
  function unlockProblem(e) {
    if (e.code === "no-fleet-host") return t("No computer to connect yet", "Nie ma jeszcze komputera do połączenia");
    if (e.code === "stale-fleet") return t("Connect returned older Fleet settings than this browser last used. Your access hasn’t changed. Try again later.",
      "Connect zwrócił starsze ustawienia Floty niż ostatnio używane w tej przeglądarce. Dostęp się nie zmienił. Spróbuj ponownie później.");
  }

  const upgradeComputerText = t("Update Nostreka on this computer first.", "Najpierw zaktualizuj Nostrekę na tym komputerze.");
  const moveTimeoutText = t("The other device doesn’t answer. Keep the code open on it and try again.",
    "Tamto urządzenie nie odpowiada. Zostaw na nim otwarty kod i spróbuj ponownie.");

  function formatUntil(ms) {
    return new Date(ms).toLocaleDateString(locale?.startsWith("pl") ? "pl" : "en-GB", { day: "numeric", month: "long" });
  }
  function formatDayTime(ms, capitalize = false) {
    const date = new Date(ms);
    if (!Number.isFinite(ms) || !Number.isFinite(date.getTime())) return "";
    const time = date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
    const diff = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 86_400_000);
    if (diff === 0) return capitalize ? t(`Today at ${time}`, `Dzisiaj o ${time}`) : t(`today at ${time}`, `dzisiaj o ${time}`);
    if (diff === 1) return capitalize ? t(`Yesterday at ${time}`, `Wczoraj o ${time}`) : t(`yesterday at ${time}`, `wczoraj o ${time}`);
    const day = formatUntil(ms);
    return t(`${day} at ${time}`, `${day} o ${time}`);
  }
  function formatLastSeen(ms) {
    const dt = formatDayTime(ms, false);
    return dt ? t("Last seen ", "Ostatnio ") + dt : "";
  }
  function formatCode(code) {
    return code ? `${code.slice(0, 3)} ${code.slice(3)}` : "";
  }
  function lockedKindLabel(kind) {
    return {
      host: t("Computer with agents", "Komputer z agentami"),
      "browser-host": serviceNames.browser,
      storage: t("Storage", "Magazyn plików"),
      mobile: t("Phone", "Telefon"),
      browser: t("Browser", "Przeglądarka"),
      session: t("Session", "Sesja"),
    }[kind] || t("Device", "Urządzenie");
  }
  function deviceDisplayName(d) {
    return d.displayName || (d.locked ? `${lockedKindLabel(d.kind)} (${d.shortId})` : d.name);
  }
  function blockQuestion(displayName) {
    const pl = `Zablokować ${displayName}?`
      .replace("Zablokować Komputer", "Zablokować komputer")
      .replace("Zablokować Telefon", "Zablokować telefon")
      .replace("Zablokować Przeglądarka", "Zablokować przeglądarkę")
      .replace("Zablokować Sesja", "Zablokować sesję")
      .replace("Zablokować Zdalna przeglądarka", "Zablokować zdalną przeglądarkę")
      .replace("Zablokować Magazyn plików", "Zablokować magazyn plików")
      .replace("Zablokować Urządzenie", "Zablokować urządzenie");
    return t(`Block ${displayName}?`, pl);
  }
  function thisComputerLabel(fleet) {
    if (fleet) {
      const own = fleet.devices[fleet.recipient]?.name;
      if (own) return own;
      const localHost = fleet.hosts.find(h => fleet.devices[h.id]?.computer === fleet.recipient);
      if (localHost) return localHost.name;
    }
    return sync.name || t("This computer", "Ten komputer");
  }

  const flow = {
    screen: "",
    from: "",
    leak: false,
    devices: null,
    devicesError: "",
    selected: null,
    intruderName: "",
    tries: 3,
    code: null,
    exhaustedCode: false,
    localHosts: null,
    localError: "",
    movingLocal: false,
    resumePhrase: null,
    pollTimer: null,
    pollAbort: null,
    freshPollTimer: null,
    freshPollAbort: null,
    blockWaiting: false,
    blockPollTimer: null,
    blockPollAbort: null,
    resumedBlocked: false,
  };
  function stopMovePoll() {
    clearTimeout(flow.pollTimer);
    flow.pollTimer = null;
    flow.pollAbort?.abort();
    flow.pollAbort = null;
  }
  function stopFreshPoll() {
    clearTimeout(flow.freshPollTimer);
    flow.freshPollTimer = null;
    flow.freshPollAbort?.abort();
    flow.freshPollAbort = null;
  }
  function stopBlockPoll() {
    clearTimeout(flow.blockPollTimer);
    flow.blockPollTimer = null;
    flow.blockPollAbort?.abort();
    flow.blockPollAbort = null;
  }
  function closeFlow({ hideCode = true } = {}) {
    stopMovePoll();
    stopFreshPoll();
    stopBlockPoll();
    if (hideCode) sync.hideMoveCode();
    Object.assign(flow, {
      screen: "", from: "", leak: false, devices: null, devicesError: "",
      selected: null, intruderName: "", tries: 3, code: null, exhaustedCode: false, localHosts: null,
      localError: "", movingLocal: false, resumePhrase: null, blockWaiting: false,
    });
    const root = get("fleetFlow");
    root.className = "";
    root.hidden = true;
    root.replaceChildren();
    update();
  }
  function openFlow(screen, opts = {}) {
    if (flow.screen === "hosts" && screen !== "hosts") {
      stopMovePoll();
      sync.hideMoveCode();
    }
    if (flow.screen === "freshSignIn" && screen !== "freshSignIn") stopFreshPoll();
    if (flow.screen === "devask" && screen !== "devask") {
      stopBlockPoll();
      flow.blockWaiting = false;
    }
    if (newFleet.page && screen !== "hosts") forgetNewFleet();
    flow.screen = screen;
    if ("from" in opts) flow.from = opts.from;
    if ("leak" in opts) flow.leak = !!opts.leak;
    if ("selected" in opts) flow.selected = opts.selected;
    if ("intruderName" in opts) flow.intruderName = opts.intruderName;
    if ("code" in opts) flow.code = opts.code;
    if ("resumePhrase" in opts) flow.resumePhrase = opts.resumePhrase;
    if ("blockWaiting" in opts) flow.blockWaiting = !!opts.blockWaiting;
    else if (screen === "devask") flow.blockWaiting = false;
    if (screen === "hostcode") flow.tries = 3;
    if (screen === "device") {
      flow.devices = null;
      flow.devicesError = "";
      loadBlockableDevices();
    }
    if (screen === "devask" && flow.blockWaiting && flow.selected?.ids?.length) {
      startBlockPoll({
        displayName: deviceDisplayName(flow.selected),
        isHost: !!flow.selected.isHost,
        ids: flow.selected.ids,
      }, true);
    }
    if (screen === "hosts") {
      flow.code = opts.code !== undefined ? opts.code : sync.moveCode;
      flow.exhaustedCode = false;
      flow.localError = "";
      flow.localHosts = null;
      if (flow.code) startMovePoll();
      if (!sync.freshMove?.knownHosts) loadLocalHosts();
    }
    if (screen === "freshSignIn") startFreshPoll();
    renderFlow();
    update();
  }

  function startBlockPoll(info, immediate = false) {
    stopBlockPoll();
    if (flow.screen !== "devask" || document.hidden || controller.signal.aborted || !info?.ids?.length) return;
    flow.blockPollAbort = new AbortController();
    const { signal } = flow.blockPollAbort;
    const tick = async () => {
      if (signal.aborted || controller.signal.aborted || flow.screen !== "devask" || document.hidden) return;
      try {
        const blocked = await sync.areDevicesBlocked(info.ids, signal);
        if (signal.aborted || flow.screen !== "devask") return;
        if (blocked) {
          stopBlockPoll();
          flow.blockWaiting = false;
          await sync.setBlockedPending({ ...info, confirmed: true }).catch(() => {});
          if (controller.signal.aborted || flow.screen !== "devask") return;
          openFlow("blocked", { selected: info });
          return;
        }
      } catch {
        // A failed poll never counts as blocked.
      }
      if (!signal.aborted && flow.screen === "devask" && !document.hidden) {
        flow.blockPollTimer = setTimeout(tick, 2000);
      }
    };
    flow.blockPollTimer = setTimeout(tick, immediate ? 0 : 2000);
  }

  async function loadBlockableDevices() {
    try {
      const list = await sync.blockableDevices(controller.signal);
      if (controller.signal.aborted || flow.screen !== "device") return;
      flow.devices = list;
      flow.devicesError = "";
    } catch {
      if (controller.signal.aborted || flow.screen !== "device") return;
      flow.devices = [];
      flow.devicesError = t("Couldn’t load devices. Check your connection and try again.",
        "Nie udało się wczytać urządzeń. Sprawdź połączenie i spróbuj ponownie.");
    }
    renderFlow();
  }

  async function loadLocalHosts() {
    try {
      const list = await sync.localMovableHosts();
      if (controller.signal.aborted || flow.screen !== "hosts") return;
      flow.localHosts = list;
      flow.localError = "";
    } catch (e) {
      if (controller.signal.aborted || flow.screen !== "hosts") return;
      flow.localHosts = [];
      flow.localError = e?.status === 426 ? upgradeComputerText : "";
    }
    renderFlow();
  }

  function startMovePoll() {
    stopMovePoll();
    if (flow.screen !== "hosts" || document.hidden || controller.signal.aborted) return;
    flow.pollAbort = new AbortController();
    const { signal } = flow.pollAbort;
    const tick = async () => {
      if (signal.aborted || controller.signal.aborted || flow.screen !== "hosts" || document.hidden) return;
      if (!flow.movingLocal) {
        try {
          const result = await sync.checkMoves(signal);
          if (signal.aborted || flow.screen !== "hosts") return;
          const changed = result.code !== flow.code || result.moved.length > 0;
          flow.code = result.code;
          flow.exhaustedCode = result.code === null;
          if (changed) {
            renderFlow();
            update();
          }
        } catch (e) {
          if (signal.aborted || flow.screen !== "hosts") return;
          if (e?.code === "passphrase") {
            stopMovePoll();
            sync.hideMoveCode();
            flow.code = null;
            renderFlow();
            return;
          }
        }
      }
      if (!signal.aborted && flow.screen === "hosts" && !document.hidden) {
        flow.pollTimer = setTimeout(tick, 1500);
      }
    };
    flow.pollTimer = setTimeout(tick, 1500);
  }

  function startFreshPoll() {
    stopFreshPoll();
    if (flow.screen !== "freshSignIn" || document.hidden || controller.signal.aborted) return;
    flow.freshPollAbort = new AbortController();
    const { signal } = flow.freshPollAbort;
    const tick = async () => {
      if (signal.aborted || controller.signal.aborted || flow.screen !== "freshSignIn" || document.hidden) return;
      try {
        const res = await sync.checkFreshSignIn(signal);
        if (signal.aborted || flow.screen !== "freshSignIn") return;
        if (res.status === "pending") {
          stopFreshPoll();
          const resume = flow.resumePhrase;
          const leak = flow.leak;
          if (resume) {
            flow.resumePhrase = null;
            await startFreshFleet(resume.passphrase, resume.kind, leak);
          } else {
            closeFlow({ hideCode: false });
            newFleet.flow = "fresh";
            newFleet.leak = leak;
            showNewFleet("save");
            update();
          }
          return;
        }
        if (res.status === "none") {
          closeFlow({ hideCode: false });
          return;
        }
      } catch (e) {
        if (signal.aborted || flow.screen !== "freshSignIn") return;
        if (e?.status === 410 || e?.status === 401) {
          stopFreshPoll();
          error = t("This request expired. Cancel and start again.", "Prośba wygasła. Anuluj ją i zacznij ponownie.");
          closeFlow({ hideCode: false });
          return;
        }
      }
      if (!signal.aborted && flow.screen === "freshSignIn" && !document.hidden) {
        flow.freshPollTimer = setTimeout(tick, 1500);
      }
    };
    flow.freshPollTimer = setTimeout(tick, 1000);
  }

  async function beginNewFleetFlow(leak) {
    if (!sync.connected && step === "pending") {
      closeFlow({ hideCode: false });
      newFleet.flow = "fresh";
      newFleet.leak = !!leak;
      showNewFleet("save");
      update();
      return;
    }
    await run(async () => {
      const res = await sync.beginFreshFleet(!!leak, controller.signal);
      if (controller.signal.aborted) return;
      if (res.status === "pending") {
        closeFlow({ hideCode: false });
        newFleet.flow = "fresh";
        newFleet.leak = !!leak;
        showNewFleet("save");
        update();
      } else {
        openTab("freshSignIn");
        openFlow("freshSignIn", { leak: !!leak, from: "fresh" });
      }
    }, t("Starting sign-in…", "Rozpoczynam logowanie…"));
  }

  async function startFreshFleet(passphrase, kind, leak = newFleet.leak) {
    let result, expired = false;
    await run(async () => {
      try {
        result = await sync.startNewFleet(passphrase, kind, { remember: sync.autoUnlock, leak }, controller.signal);
      } catch (e) {
        if (sync.connected && (e.status === 401 || e.status === 410)) {
          expired = true;
          await sync.cancelFreshFleet();
          await sync.beginFreshFleet(leak, controller.signal);
          return;
        }
        throw e;
      }
    }, t("Starting a new Fleet…", "Zakładam nową Flotę…"), e => e.status === 426 ? upgradeComputerText : "");
    if (controller.signal.aborted) return;
    if (expired) {
      openTab("freshSignIn");
      openFlow("freshSignIn", { leak, from: "fresh", resumePhrase: { passphrase, kind } });
      return;
    }
    if (result) {
      forgetNewFleet();
      openFlow("hosts", { code: result.code });
    }
  }

  function pickRow(title, caption, action) {
    const row = element("button");
    row.type = "button";
    row.className = "pick";
    const text = element("span");
    text.append(element("strong", title));
    if (caption) text.append(element("small", caption));
    const chevron = element("span", "›");
    chevron.className = "chevron";
    chevron.setAttribute("aria-hidden", "true");
    row.append(text, chevron);
    row.addEventListener("click", action);
    return row;
  }

  function todoList(...items) {
    const list = element("ol");
    list.className = "todo";
    for (const item of items) {
      const li = element("li");
      const body = element("span");
      if (typeof item === "string") body.textContent = item;
      else body.append(...item);
      li.append(body);
      list.append(li);
    }
    return list;
  }

  function flowActions(...items) {
    const row = element("div");
    row.className = "actions";
    row.append(...items.filter(Boolean));
    return row;
  }

  function plainBtn(label, action) {
    const b = button(label, action);
    b.className = "plain";
    return b;
  }

  function primaryBtn(label, action) {
    const b = button(label, action);
    b.className = "primary";
    return b;
  }

  function renderFlow() {
    const root = get("fleetFlow");
    if (!flow.screen) {
      root.className = "";
      root.hidden = true;
      root.replaceChildren();
      return;
    }
    root.hidden = false;
    root.className = "alone";
    const box = element("div");
    box.className = "box";
    const title = text => {
      const h = element("h2", text);
      h.tabIndex = -1;
      return h;
    };

    if (flow.screen === "lost") {
      const rows = element("div");
      rows.className = "rows";
      rows.append(
        pickRow(t("A device", "Urządzenie"), t("Block it without the passphrase", "Zablokujesz je bez frazy"),
          () => openFlow("device", { from: "lost" })),
        pickRow(t("My passphrase", "Fraza"), t("Set a new one", "Ustawisz nową"),
          () => openFlow("lostphrase", { from: "lost" })),
      );
      const h = title(t("What did you lose?", "Co zginęło?"));
      box.append(h, rows, flowActions(plainBtn(t("Back", "Wróć"), () => closeFlow())));
      root.replaceChildren(box);
      return h.focus();
    }

    if (flow.screen === "device") {
      const h = title(t("Which device?", "Które urządzenie?"));
      box.append(h);
      if (flow.devices === null) {
        box.append(element("p", t("Loading…", "Wczytywanie…")));
      } else if (flow.devicesError) {
        const err = element("p", flow.devicesError);
        err.className = "error";
        err.role = "alert";
        box.append(err, flowActions(button(t("Devices on the Connect account", "Urządzenia na koncie Connect"), () => openTab("devices"))));
      } else if (!flow.devices.length) {
        box.append(element("p", t("No other devices found.", "Nie znaleziono innych urządzeń.")),
          flowActions(button(t("Devices on the Connect account", "Urządzenia na koncie Connect"), () => openTab("devices"))));
      } else {
        const rows = element("div");
        rows.className = "rows";
        for (const d of flow.devices) {
          const label = d.locked ? lockedKindLabel(d.kind) : d.name;
          const time = d.online ? "Online" : d.lastUsed ? formatLastSeen(d.lastUsed) : "";
          const caption = [time, d.shortId && `ID ${d.shortId}`].filter(Boolean).join(", ");
          rows.append(pickRow(label, caption, () => openFlow("devask", { selected: d, from: "device" })));
        }
        box.append(rows);
        if (!sync.fleet) {
          box.append(element("small", t("Unlock Fleet to see the names.", "Nazwy zobaczysz po odblokowaniu Floty.")));
        }
      }
      box.append(flowActions(plainBtn(t("Back", "Wróć"), () => openFlow("lost"))));
      root.replaceChildren(box);
      return h.focus();
    }

    if (flow.screen === "devask") {
      const d = flow.selected;
      if (!d) return openFlow("device");
      const displayName = deviceDisplayName(d);
      const h = title(blockQuestion(displayName));
      const info = { displayName, isHost: !!d.isHost, ids: d.ids };
      const doBlock = primaryBtn(t("Block", "Zablokuj"), () => {
        openTab("devices", d.ids);
        flow.blockWaiting = true;
        sync.setBlockedPending({ ...info, confirmed: false }).catch(() => {});
        startBlockPoll(info, false);
        renderFlow();
      });
      const waitNote = flow.blockWaiting ? Object.assign(
        element("p", t("Confirm the block on the page that opened.", "Potwierdź blokadę na otwartej stronie.")),
        { className: "muted", role: "status" },
      ) : null;
      box.append(
        h,
        element("p", t("This device will lose access to Fleet, Tet and your computers. Data on its disk will stay.",
          "To urządzenie straci dostęp do Floty, Teta i Twoich komputerów. Dane na jego dysku zostaną.")),
        ...(waitNote ? [waitNote] : []),
        flowActions(doBlock, plainBtn(t("Back", "Wróć"), () => {
          stopBlockPoll();
          flow.blockWaiting = false;
          sync.clearBlockedPending().catch(() => {});
          openFlow("device");
        })),
      );
      root.replaceChildren(box);
      return h.focus();
    }

    if (flow.screen === "blocked") {
      const info = flow.selected || sync.blockedPending;
      if (!info) return closeFlow();
      const h = title(t(`Blocked: ${info.displayName}`, `Zablokowano: ${info.displayName}`));
      box.append(h);
      const anyOffline = !sync.fleet || sync.devices.some(d => d.operator && !d.blocked && !info.ids?.includes(d.id) && d.online === false);
      if (anyOffline) {
        const p = element("p", t("One of your computers is offline. It will block this device when it reconnects.",
          "Jeden z Twoich komputerów jest offline. Zablokuje to urządzenie, gdy się połączy."));
        p.className = "muted";
        box.append(p);
      }
      if (info.isHost) {
        const note = element("div");
        note.className = "box warn-note";
        note.append(
          element("strong", t("Sign it out of other services", "Wyloguj go z innych usług")),
          element("p", t("Agents may have left sign-ins to GitHub, model providers and other services on it. This block doesn’t cover them.",
            "Agenci mogli zostawić na nim loginy do GitHuba, dostawców modeli i innych usług. Ta blokada ich nie obejmuje.")),
        );
        box.append(note);
      }
      const ask = element("div");
      ask.className = "box";
      ask.append(
        element("strong", t("Was your Fleet passphrase on it?", "Czy była na nim fraza Floty?")),
        element("small", t("In a note or a photo, for example.", "Na przykład w notatce lub na zdjęciu.")),
        flowActions(
          button(t("No", "Nie"), async () => {
            await sync.clearBlockedPending().catch(() => {});
            closeFlow();
          }),
          button(t("Yes, or not sure", "Tak lub nie wiem"), async () => {
            await sync.clearBlockedPending().catch(() => {});
            openFlow("fresh", { leak: true, from: "blocked", selected: info });
          }),
        ),
      );
      box.append(
        ask,
        element("small", t("If you find the device, unblock it with your passphrase.",
          "Jeśli urządzenie się znajdzie, odblokujesz je frazą.")),
      );
      root.replaceChildren(box);
      return h.focus();
    }

    if (flow.screen === "intruder") {
      box.className = "box warn-note";
      const h = title(t(`Blocked: ${flow.intruderName}`, `Zablokowano: ${flow.intruderName}`));
      box.append(
        h,
        element("p", t("Whoever added this device may have the key to your Fleet. Changing the passphrase won’t revoke it.",
          "Kto dodał to urządzenie, może mieć klucz do Floty. Zmiana frazy go nie unieważni.")),
        flowActions(
          primaryBtn(t("Start a new Fleet", "Załóż nową Flotę"), () => openFlow("fresh", { leak: true, from: "" })),
          plainBtn(t("It’s my device", "To moje urządzenie"), () => closeFlow()),
        ),
      );
      root.replaceChildren(box);
      return h.focus();
    }

    if (flow.screen === "lostphrase") {
      const phones = sync.fleet ? sync.phoneKeys : [];
      const h = title(t("Set a new passphrase on your phone", "Ustaw nową frazę telefonem"));
      const sub = element("p", phones.length
        ? t(`Use ${phones[0].name}.`, `Użyj telefonu ${phones[0].name}.`)
        : t("You need a phone with Face ID or fingerprint turned on for Fleet.",
          "Potrzebujesz telefonu z włączonym Face ID lub odciskiem palca dla Floty."));
      sub.className = "muted";
      const step2 = [t("Choose ", "Wybierz "), element("strong", t("Set a new passphrase", "Ustaw nową frazę")), "."];
      box.append(
        h, sub,
        todoList(t("On the phone, open Settings → Fleet.", "Otwórz w nim Ustawienia → Flota."), step2),
        flowActions(
          button(t("I don’t have such a phone", "Nie mam takiego telefonu"), () => openFlow("fresh", { leak: false, from: "lostphrase" })),
          plainBtn(t("Back", "Wróć"), () => flow.from === "lost" ? openFlow("lost") : closeFlow()),
        ),
      );
      root.replaceChildren(box);
      return h.focus();
    }

    if (flow.screen === "fresh") {
      const h = title(t("Start a new Fleet", "Załóż nową Flotę"));
      const lead = element("p", flow.leak
        ? t("Whoever knows your passphrase may already have the key to your Fleet. Changing the passphrase won’t revoke it.",
          "Kto zna Twoją frazę, może mieć już klucz do Floty. Zmiana frazy go nie unieważni.")
        : t("You can’t open the old Fleet without its passphrase. Conversations and files stay on your computers.",
          "Bez frazy nie otworzysz starej Floty. Rozmowy i pliki zostaną na Twoich komputerach."));
      const until = formatUntil(Date.now() + 30 * 86_400_000);
      const tail = element("p", flow.leak
        ? t("Move your computers right away. Until then, the old passphrase works on them.",
          "Przenieś komputery od razu. Do tego czasu działa na nich stara fraza.")
        : t(`Computers work as before until you move them. If you find the old passphrase, you can restore the old Fleet until ${until}.`,
          `Do czasu przeniesienia komputery działają jak dotąd. Jeśli znajdziesz starą frazę, do ${until} przywrócisz nią starą Flotę.`));
      tail.className = "muted";
      const canHaveContacts = !sync.fleet || sync.fleet.hosts.some(h => h.services.includes("tet"));
      const contactsNote = canHaveContacts && Object.assign(
        element("p", t("Contacts with other people’s Tets have to be confirmed again on both sides.",
          "Kontakty z Tetami innych osób trzeba będzie potwierdzić ponownie po obu stronach.")),
        { className: "muted" },
      );
      const backAction = () => {
        if (flow.from === "blocked" && flow.selected) return openFlow("blocked", { selected: flow.selected });
        if (flow.from === "lostphrase") return openFlow("lostphrase", { from: "" });
        if (flow.from === "lost") return openFlow("lost");
        closeFlow();
      };
      box.append(
        h, lead,
        todoList(
          t("Save a new passphrase.", "Zapisz nową frazę."),
          t("Enter a code at each computer with agents.", "Wpisz kod przy każdym komputerze z agentami."),
        ),
        tail,
        ...(contactsNote ? [contactsNote] : []),
        flowActions(
          primaryBtn(t("Start a new Fleet", "Załóż nową Flotę"), () => beginNewFleetFlow(flow.leak)),
          plainBtn(t("Back", "Wróć"), backAction),
        ),
      );
      root.replaceChildren(box);
      return h.focus();
    }

    if (flow.screen === "freshSignIn") {
      const h = title(t("Start a new Fleet", "Załóż nową Flotę"));
      box.append(
        h,
        element("p", t("Check the server and account in the sign-in tab, then return to Fleet.",
          "Sprawdź serwer i konto w karcie logowania, potem wróć do Floty.")),
        flowActions(
          primaryBtn(t("Sign in to Nostreka", "Zaloguj się do Nostreki"), () => openTab("freshSignIn")),
          plainBtn(t("Cancel", "Anuluj"), () => run(async () => {
            await sync.cancelFreshFleet();
            closeFlow({ hideCode: false });
          })),
        ),
      );
      root.replaceChildren(box);
      return h.focus();
    }

    if (flow.screen === "hosts") {
      const fm = sync.freshMove;
      const movedMap = fm?.moved ?? {};
      const fleetHostIds = new Set((sync.fleet?.hosts ?? []).map(h => h.id));
      const known = fm?.knownHosts;
      const entries = [];
      if (Array.isArray(known)) {
        const covered = new Set();
        for (const c of known) {
          for (const id of c.hostIds) covered.add(id);
          const moved = c.hostIds.length > 0 && c.hostIds.every(id => !!movedMap[id] || fleetHostIds.has(id));
          entries.push({ name: c.name, moved, here: !!c.here });
        }
        for (const m of Object.values(movedMap)) {
          if (!covered.has(m.id)) entries.push({ name: m.name, moved: true, here: false });
        }
      } else {
        const localWaiting = (flow.localHosts ?? []).filter(h => !movedMap[h.id] && !fleetHostIds.has(h.id));
        if (localWaiting.length) {
          entries.push({ name: localWaiting[0].name || t("This computer", "Ten komputer"), moved: false, here: true });
        }
        for (const m of Object.values(movedMap)) {
          entries.push({ name: m.name, moved: true, here: false });
        }
      }
      const allMoved = Array.isArray(known) && known.length > 0 && entries.every(e => e.moved);
      if (allMoved) stopMovePoll();

      // Reopening later (after closing browser or 30-min window) needs the passphrase to open the code.
      if (!allMoved && !sync.moveCode && flow.code === null && !flow.exhaustedCode) {
        const h = title(t("Move your computers", "Przenieś komputery"));
        const wrong = element("p");
        wrong.className = "error";
        wrong.role = "alert";
        const field = passphraseField({ submit: openCode, title: t("Fleet passphrase", "Fraza Floty") });
        const accept = primaryBtn(t("Continue", "Dalej"), openCode);
        box.append(h, field.node, wrong, flowActions(accept, plainBtn(t("Back", "Wróć"), () => closeFlow())));
        root.replaceChildren(box);
        showPhraseFields(field);
        field.focus();
        async function openCode() {
          wrong.textContent = field.problem;
          if (field.problem) return field.focus();
          accept.disabled = field.disabled = true;
          try {
            const code = await sync.showMoveCode(field.value, controller.signal);
            if (controller.signal.aborted || flow.screen !== "hosts") return;
            flow.code = code;
            flow.exhaustedCode = false;
            startMovePoll();
            renderFlow();
          } catch (e) {
            if (controller.signal.aborted) return;
            wrong.textContent = e?.status === 403 ? field.wrong : phraseUnchecked;
            field.focus();
          } finally {
            accept.disabled = field.disabled = false;
          }
        }
        return;
      }

      const h = title(allMoved ? t("Computers moved", "Komputery przeniesione") : t("Move your computers", "Przenieś komputery"));
      box.append(h);
      if (!allMoved) {
        const sub = element("p", t("On each computer with agents, open Nostreka and enter this code:",
          "Na każdym komputerze z agentami otwórz Nostrekę i wpisz kod:"));
        sub.className = "muted";
        box.append(sub);
        if (flow.code) {
          const codeNode = element("div", formatCode(flow.code));
          codeNode.className = "move-code";
          codeNode.dir = "ltr";
          box.append(codeNode);
        } else {
          box.append(flowActions(primaryBtn(t("Show a new code", "Pokaż nowy kod"), () => {
            try {
              flow.code = sync.nextMoveCode();
              flow.exhaustedCode = false;
              renderFlow();
            } catch {
              flow.exhaustedCode = false;
              flow.code = null;
              renderFlow();
            }
          })));
        }
        const sshSub = element("p", t("On a server, run this over SSH:", "Na serwerze uruchom przez SSH:"));
        sshSub.className = "muted";
        const cmd = element("code", "nostreka-ai connect move");
        cmd.className = "fleet-code-cmd";
        cmd.dir = "ltr";
        box.append(sshSub, cmd);
      } else {
        const ok = element("p", t("The old passphrase and old devices can’t reach them any more.",
          "Stara fraza i stare urządzenia nie mają już do nich dostępu."));
        ok.className = "working";
        ok.role = "status";
        box.append(ok);
      }

      if (flow.localError) {
        const err = element("p", flow.localError);
        err.className = "error";
        err.role = "alert";
        box.append(err);
      }

      if (entries.length) {
        const rows = element("div");
        rows.className = "rows";
        for (const entry of entries) {
          const caption = entry.moved ? t("Moved", "Przeniesiony")
            : entry.here ? t("This computer", "Ten komputer")
            : t("Waiting for the code", "Czeka na kod");
          const detail = info(entry.name, caption);
          if (entry.moved) detail.lastChild.className = "working";
          const action = !entry.moved && entry.here ? primaryBtn(t("Move", "Przenieś"), async () => {
            if (flow.movingLocal) return;
            flow.movingLocal = true;
            flow.localError = "";
            renderFlow();
            try {
              await sync.moveThisComputer(controller.signal);
              if (controller.signal.aborted) return;
              flow.localHosts = [];
            } catch (e) {
              if (controller.signal.aborted) return;
              if (e?.code === "passphrase") {
                stopMovePoll();
                sync.hideMoveCode();
                flow.code = null;
                flow.exhaustedCode = false;
              } else {
                flow.localError = e?.status === 426 ? upgradeComputerText
                  : e?.code === "move-timeout" ? moveTimeoutText
                  : t("Couldn’t move this computer. Check your connection and try again.",
                    "Nie udało się przenieść komputera. Sprawdź połączenie i spróbuj ponownie.");
              }
            } finally {
              flow.movingLocal = false;
              if (!controller.signal.aborted && flow.screen === "hosts") {
                renderFlow();
                update();
              }
            }
          }) : null;
          if (action) action.disabled = flow.movingLocal || !flow.code;
          rows.append(line(detail, ...(action ? [action] : [])));
        }
        box.append(rows);
      }
      if (!Array.isArray(known) && !allMoved) {
        box.append(element("small", t("Computers you move will appear here.", "Przeniesione komputery pojawią się tutaj.")));
      }
      const hasAnyMoved = entries.some(e => e.moved);
      const finishDone = primaryBtn(t("Done", "Gotowe"), () => run(async () => {
        await sync.finishFreshMove();
        done = t("Your new Fleet is ready.", "Nowa Flota gotowa.");
        closeFlow();
      }));
      const finishLater = plainBtn(t("Finish later", "Dokończ później"), () => closeFlow());
      box.append(flowActions(
        ...(allMoved ? [finishDone]
          : (!Array.isArray(known) && hasAnyMoved) || (Array.isArray(known) && !known.length) ? [finishDone, finishLater]
          : [finishLater]),
      ));
      root.replaceChildren(box);
      return h.focus();
    }

    if (flow.screen === "hostcode") {
      const name = thisComputerLabel(sync.fleet);
      const h = title(t("Enter the code", "Wpisz kod"));
      const label = element("label", t("Code", "Kod"));
      const input = element("input");
      input.type = "text";
      input.className = "digits";
      input.inputMode = "numeric";
      input.maxLength = 7;
      input.autocomplete = "off";
      input.dir = "ltr";
      label.append(input);
      const wrong = element("p");
      wrong.className = "error";
      wrong.role = "alert";
      const submitBtn = primaryBtn(
        name === t("This computer", "Ten komputer") ? t("Move this computer", "Przenieś ten komputer") : t(`Move ${name}`, `Przenieś ${name}`),
        submitCode,
      );
      input.addEventListener("keydown", event => {
        if (event.key === "Enter" && !event.isComposing && !event.repeat) {
          event.preventDefault();
          submitCode();
        }
      });
      box.append(
        h,
        element("p", t("It’s on the device where you started the new Fleet. Don’t enter a code someone else gave you.",
          "Jest na urządzeniu, na którym zakładasz nową Flotę. Nie wpisuj kodu od innej osoby.")),
        label, wrong,
        flowActions(submitBtn, plainBtn(t("Cancel", "Anuluj"), () => closeFlow())),
      );
      root.replaceChildren(box);
      input.focus();
      async function submitCode() {
        if (submitBtn.disabled) return;
        const digits = input.value.replace(/\s/g, "");
        if (!/^\d{6}$/.test(digits)) {
          wrong.textContent = t("The code has six digits.", "Kod ma sześć cyfr.");
          return input.focus();
        }
        wrong.textContent = "";
        submitBtn.disabled = input.disabled = true;
        try {
          await sync.moveToNewFleet(digits, name, controller.signal);
          if (controller.signal.aborted) return;
          closeFlow();
        } catch (e) {
          if (controller.signal.aborted) return;
          if (e?.code === "wrong-code") {
            flow.tries--;
            if (flow.tries > 0) {
              wrong.textContent = t(`Code doesn’t match. Attempts left: ${flow.tries}.`,
                `Kod nie pasuje. Pozostałe próby: ${flow.tries}.`);
            } else {
              flow.tries = 3;
              wrong.textContent = t("Too many attempts. Enter the new code from the other device.",
                "Za dużo prób. Wpisz nowy kod z tamtego urządzenia.");
            }
          } else if (e?.code === "move-timeout") {
            wrong.textContent = moveTimeoutText;
          } else if (e?.status === 426) {
            wrong.textContent = upgradeComputerText;
          } else {
            wrong.textContent = t("Couldn’t move this computer. Check your connection and try again.",
              "Nie udało się przenieść komputera. Sprawdź połączenie i spróbuj ponownie.");
          }
          input.focus();
          input.select();
        } finally {
          submitBtn.disabled = input.disabled = false;
        }
      }
      return;
    }

    if (flow.screen === "notme") {
      const h = title(t("Someone has access to your account", "Ktoś ma dostęp do Twojego konta"));
      const rows = element("div");
      rows.className = "rows";
      rows.append(line(
        info(t("Change your account password", "Zmień hasło do konta"), t("This signs them out", "Wyloguje tę osobę")),
        primaryBtn(t("Change", "Zmień"), () => openTab("password")),
      ));
      const old = sync.oldFleets[0];
      if (old) {
        const until = formatUntil(old.until);
        rows.append(line(
          info(t("Restore your Fleet", "Przywróć swoją Flotę"),
            t(`With your passphrase, until ${until}`, `Swoją frazą, do ${until}`)),
          button(t("Restore", "Przywróć"), () => openFlow("restore", { from: "notme" })),
        ));
      }
      box.append(
        h,
        element("p", t("They can’t move your computers without a code entered at each one.",
          "Nie przeniesie Twoich komputerów bez kodu wpisanego przy każdym z nich.")),
        rows,
        flowActions(plainBtn(t("Back", "Wróć"), () => closeFlow())),
      );
      root.replaceChildren(box);
      return h.focus();
    }

    if (flow.screen === "restore") {
      const old = sync.oldFleets[0];
      if (!old) return closeFlow();
      const h = title(t("Restore the old Fleet", "Przywróć starą Flotę"));
      const sub = element("p", t("Its devices come back too. Computers you moved to the new one have to be moved back.",
        "Wrócą też jej urządzenia. Komputery przeniesione do nowej trzeba przenieść z powrotem."));
      sub.className = "muted";
      const wrong = element("p");
      wrong.className = "error";
      wrong.role = "alert";
      const field = passphraseField({ submit: doRestore, title: t("Old Fleet passphrase", "Fraza starej Floty") });
      const accept = primaryBtn(t("Restore", "Przywróć"), doRestore);
      box.append(
        h, sub, field.node, wrong,
        flowActions(accept, plainBtn(t("Cancel", "Anuluj"), () => flow.from === "notme" ? openFlow("notme") : closeFlow())),
      );
      root.replaceChildren(box);
      field.show();
      sync.oldFleetPhraseKind(old.id, controller.signal).then(kind => {
        if (controller.signal.aborted || flow.screen !== "restore" || kind === field.kind || !field.empty) return;
        const focused = field.node.contains(document.activeElement);
        field.show(kind);
        if (focused) field.focus();
      });
      field.focus();
      async function doRestore() {
        if (accept.disabled) return;
        wrong.textContent = field.problem;
        if (field.problem) return field.focus();
        wrong.textContent = "";
        accept.disabled = field.disabled = true;
        try {
          const { movedCount } = await sync.restoreFleet(field.value, old.id, controller.signal);
          if (controller.signal.aborted) return;
          done = t("Old Fleet restored.", "Przywrócono starą Flotę.") + (movedCount
            ? t(` Computers still in the new one: ${movedCount}. Move them back.`,
              ` Komputery w nowej: ${movedCount}. Przenieś je z powrotem.`)
            : "");
          closeFlow();
        } catch (e) {
          if (controller.signal.aborted) return;
          wrong.textContent = e?.status === 403 ? field.wrong : phraseUnchecked;
          field.focus();
        } finally {
          accept.disabled = field.disabled = false;
        }
      }
      return;
    }
  }

  let replacementKey = "", movedDoneKey = "", bannerKey = "";
  function renderReplacementAndBanners(fleet, pending) {
    const rep = signedIn() ? sync.replacement : null;
    const repVisible = !!rep && !sync.replacementDismissed;
    const rKey = JSON.stringify([repVisible, rep, thisComputerLabel(fleet)]);
    if (rKey !== replacementKey) {
      replacementKey = rKey;
      const root = get("replacementNotice");
      root.hidden = !repVisible;
      if (!repVisible) root.replaceChildren();
      else {
        const name = thisComputerLabel(fleet);
        const when = formatDayTime(rep.at, true);
        const head = element("div");
        head.className = "notice-head";
        const heading = element("h2", rep.restored
          ? t("The previous Fleet was restored on your account", "Na Twoim koncie przywrócono poprzednią Flotę")
          : t("A new Fleet was started on your account", "Na Twoim koncie założono nową Flotę"));
        const dismiss = plainBtn("×", () => run(() => sync.dismissReplacement()));
        dismiss.className = "plain notice-dismiss";
        dismiss.ariaLabel = t("Dismiss", "Zamknij");
        head.append(heading, dismiss);
        const body = element("p", rep.restored
          ? t(`${when}. ${name} stays in the new one until you move it.`,
            `${when}. ${name} zostanie w nowej, dopóki go nie przeniesiesz.`)
          : t(`${when}. ${name} stays in the old one until you move it.`,
            `${when}. ${name} zostanie w starej, dopóki go nie przeniesiesz.`));
        const notMe = button(t("It wasn’t me", "To nie ja"), () => openFlow("notme"));
        notMe.className = "danger";
        root.replaceChildren(
          head, body,
          flowActions(primaryBtn(t("Move this computer", "Przenieś ten komputer"), () => openFlow("hostcode")), notMe),
        );
      }
    }

    const doneInfo = signedIn() ? sync.movedDone : null;
    const dKey = JSON.stringify(doneInfo);
    if (dKey !== movedDoneKey) {
      movedDoneKey = dKey;
      const root = get("movedDoneNotice");
      root.hidden = !doneInfo;
      if (!doneInfo) root.replaceChildren();
      else {
        const head = element("div");
        head.className = "notice-head";
        const dismiss = plainBtn("×", () => run(() => sync.dismissMovedDone()));
        dismiss.className = "plain notice-dismiss";
        dismiss.ariaLabel = t("Dismiss", "Zamknij");
        head.append(element("h2", t(`${doneInfo.name} moved`, `${doneInfo.name} przeniesiony`)), dismiss);
        root.replaceChildren(
          head,
          element("p", t("Conversations and agents work as before. Old devices can’t reach it any more.",
            "Rozmowy i agenci działają bez zmian. Stare urządzenia nie mają już do niego dostępu.")),
        );
      }
    }

    const fm = fleet ? sync.freshMove : null;
    const old = (signedIn() || pending) && !rep ? sync.oldFleets[0] : null;
    const pendingFreshSignIn = signedIn() && !!sync.freshSignIn;
    const repDismissed = !!rep && sync.replacementDismissed;
    const fleetHostIds = new Set((fleet?.hosts ?? []).map(h => h.id));
    let fmPending = false, fmCount = 0, fmTotal = null;
    if (fm) {
      const movedMap = fm.moved ?? {};
      if (Array.isArray(fm.knownHosts)) {
        fmTotal = fm.knownHosts.length;
        fmCount = fm.knownHosts.filter(c => c.hostIds.length > 0 && c.hostIds.every(id => !!movedMap[id] || fleetHostIds.has(id))).length;
        fmPending = fmTotal === 0 || fmCount < fmTotal;
      } else {
        fmCount = Object.keys(movedMap).length;
        fmPending = true;
      }
    }
    const bKey = JSON.stringify([pendingFreshSignIn, fmPending, fmCount, fmTotal, old, repDismissed]);
    if (bKey !== bannerKey) {
      bannerKey = bKey;
      const root = get("fleetBanner");
      const rows = [];
      if (pendingFreshSignIn) {
        rows.push(line(
          info(t("New Fleet", "Nowa Flota"), t("Check the server and account in the sign-in tab, then return to Fleet.",
            "Sprawdź serwer i konto w karcie logowania, potem wróć do Floty.")),
          flowActions(
            primaryBtn(t("Finish", "Dokończ"), () => openFlow("freshSignIn", { leak: sync.freshSignInLeak })),
            plainBtn(t("Cancel", "Anuluj"), () => run(() => sync.cancelFreshFleet())),
          ),
        ));
      } else if (fmPending) {
        const sub = fmTotal != null
          ? t(`Computers moved: ${fmCount} of ${fmTotal}`, `Przeniesione komputery: ${fmCount} z ${fmTotal}`)
          : fmCount > 0 ? t(`Computers moved: ${fmCount}`, `Przeniesione komputery: ${fmCount}`)
          : t("Move your computers", "Przenieś komputery");
        rows.push(line(
          info(t("New Fleet", "Nowa Flota"), sub),
          primaryBtn(t("Finish", "Dokończ"), () => openFlow("hosts")),
        ));
      }
      if (repDismissed) {
        const notMe = button(t("It wasn’t me", "To nie ja"), () => openFlow("notme"));
        notMe.className = "danger";
        rows.push(line(
          info(t("New Fleet", "Nowa Flota"), t("A new Fleet was started on your account", "Na Twoim koncie założono nową Flotę")),
          flowActions(primaryBtn(t("Move this computer", "Przenieś ten komputer"), () => openFlow("hostcode")), notMe),
        ));
      }
      if (old) {
        const until = formatUntil(old.until);
        rows.push(line(
          info(t("Old Fleet", "Stara Flota"), t(`Can be restored until ${until}`, `Do przywrócenia do ${until}`)),
          button(t("Restore", "Przywróć"), () => openFlow("restore")),
        ));
      }
      root.hidden = !rows.length;
      root.replaceChildren(...rows);
    }
  }

  let noticeKey = "";
  function renderFleetNotices(fleet) {
    const events = sync.fleetEvents;
    const key = JSON.stringify([events, !!fleet]);
    if (key === noticeKey) return;
    noticeKey = key;
    const root = get("fleetNotice");
    if (!events.length) {
      root.hidden = true;
      return root.replaceChildren();
    }
    root.hidden = false;
    const items = [];
    for (const ev of events) {
      const card = element("div");
      if (ev.kind === "device-added") {
        const name = (ev.deviceId && fleet?.devices?.[ev.deviceId]?.name) ||
          ev.deviceId?.slice(0, 12) || t("New device", "Nowe urządzenie");
        card.append(
          element("h2", t("New device in your Fleet", "Nowe urządzenie we Flocie")),
          element("p", `${name}, ${new Date(ev.at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}`),
        );
        const actions = element("div");
        actions.className = "actions";
        if (ev.deviceId && sync.devices.some(d => d.id === ev.deviceId && !d.blocked && d.canRemove)) {
          const blockBtn = button(t("Block", "Zablokuj"), () => run(async () => {
            // `run` asks for the passphrase. Without it the device keeps its access and the notice stays.
            await sync.remove(ev.deviceId);
            await sync.dismissFleetEvent(ev.id);
            if (typeof openFlow === "function") openFlow("intruder", { intruderName: name });
          }));
          blockBtn.className = "danger";
          actions.append(blockBtn);
        }
        const okBtn = button(t("It’s me", "To ja"), () => run(() => sync.dismissFleetEvent(ev.id)));
        okBtn.className = "plain";
        actions.append(okBtn);
        card.append(actions);
      } else if (ev.kind === "passphrase-changed") {
        const actor = ev.actorId && fleet?.devices?.[ev.actorId]?.name;
        card.append(
          element("h2", t("Fleet passphrase was changed", "Fraza Floty została zmieniona")),
          element("p", actor
            ? t(`Changed on ${actor}.`, `Zmieniona na urządzeniu ${actor}.`)
            : t("Changed on another device.", "Zmieniona na innym urządzeniu.")),
        );
        const actions = element("div");
        actions.className = "actions";
        const okBtn = button(t("OK", "OK"), () => run(() => sync.dismissFleetEvent(ev.id)));
        okBtn.className = "plain";
        actions.append(okBtn);
        card.append(actions);
      }
      items.push(card);
    }
    root.replaceChildren(...items);
  }

  let remindedFleet, remindedChange;
  function renderPhraseCheck(fleet) {
    renderFleetNotices(fleet);
    const { checked, due } = sync.phraseCheck;
    get("recovery").hidden = !fleet;
    const phones = sync.phoneKeys;
    message("recoveryPhoneHint", phones.length
      ? phones.map(p => `${p.name}, ${phoneBiometryLabel(p.biometry)}`).join(" · ")
      : t("Sets a new passphrase if you lose this one. Turn it on in Settings → Fleet on your phone.",
        "Ustawi nową frazę, gdy zgubisz obecną. Włącz w Ustawienia → Flota na telefonie."));
    get("recoveryPhoneState").hidden = !phones.length;
    const agentComputers = fleet ? new Set(fleet.hosts
      .filter(h => h.services.includes("host") && !sync.devices.some(d => d.id === h.id && d.blocked))
      .map(h => fleet.devices[h.id]?.computer ?? h.id)) : null;
    get("soloHostNote").hidden = !fleet || agentComputers.size !== 1;
    const changed = !!sync.passphraseChanged, ask = !!fleet && (due || changed || sync.tabsNeedPhrase);
    if (fleet && !busy) {
      if (sync.passphraseUnsure && !newFleet.page) changeResult("unsure");
      else if (!sync.passphraseUnsure && newFleet.page === "unsure") forgetNewFleet();
    }
    renderPhraseHints();
    get("changePhrase").disabled = newFleet.page === "unsure";
    get("phraseReminder").hidden = !ask;
    const days = checked && Math.round((new Date(checked).setHours(12, 0, 0, 0) - new Date().setHours(12, 0, 0, 0)) / 86_400_000);
    message("phraseChecked", checked ? t("Checked ", "Sprawdzona ") +
      new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(Math.min(days, 0), "day") : "");
    const asked = ask ? fleet : null;
    if (asked === remindedFleet && changed === remindedChange) return;
    remindedFleet = asked;
    remindedChange = changed;
    message("reminderError", "");
    if (asked) showPhraseFields(reminder);
    else reminder.clear();
  }
  get("checkPhrase").addEventListener("click", async () => {
    if (await checkPhrase(reminder, get("checkPhrase"), text => message("reminderError", text, true))) {
      done = t("Your passphrase is correct.", "Fraza się zgadza.");
      update();
    }
    if (!get("phraseReminder").hidden) reminder.focus();
  });
  get("noPhrase").addEventListener("click", () => openFlow("lostphrase", { from: "" }));
  get("dismissPhrase").addEventListener("click", () => run(() => sync.dismissPhraseCheck()));
  get("lostSomething").addEventListener("click", () => openFlow("lost"));
  get("noUnlockPhrase").addEventListener("click", () => openFlow("lostphrase", { from: "" }));
  get("lostLocked").addEventListener("click", () => openFlow("lost"));

  // The new computer advertises sync only after pairing and connecting its tools to Tet.
  // Never infer support from the advertised services at the start of pairing.
  let guidanceKey;
  const syncNotes = new Map();
  function renderSyncNotes(synced) {
    for (const [environmentId, note] of syncNotes) {
      const { at, refused } = synced.find(row => row.environmentId === environmentId) ?? {};
      const last = at && t("Last synced: ", "Ostatnia synchronizacja: ") +
        new Date(at).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });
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
    message("guidanceHint", !fleet ? t("Connect and unlock Fleet to sync with other computers.",
      "Połącz się i odblokuj Flotę, żeby synchronizować z innymi komputerami.") :
      t("Pair a supported computer in Fleet and let Tet run agents there.",
        "Dodaj obsługiwany komputer we Flocie i zezwól Tetowi na uruchamianie tam agentów."));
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

  function hostRoleSummary(services, { isHome = false, hasHome = false } = {}) {
    return [
      services.includes("tet") && (isHome ? tetHome : hasHome ? t("Tet home candidate", "Kandydat na dom Teta") : tetHome),
      services.includes("host") && t("Runs agents", "Uruchamia agentów"),
      services.includes("tools") && !services.includes("host") && serviceNames.tools,
      services.includes("browser") && serviceNames.browser,
      services.includes("storage") && t("Stores Space files", "Przechowuje pliki Spaces"),
    ].filter(Boolean).join(" · ");
  }

  let fleetKey, rememberIdentity;
  const directPhrase = passphraseField({ submit: () => get("directList").click() });
  get("directPhrase").append(directPhrase.node);
  let directIdentity, directTimeout;
  function clearDirect() {
    clearTimeout(directTimeout);
    directPhrase.clear();
    get("directTargets").replaceChildren();
    message("directError", "");
  }
  get("directBlock").addEventListener("toggle", () => {
    clearDirect();
    if (get("directBlock").open) {
      directPhrase.show(sync.offlinePhraseKind);
      directPhrase.focus();
    }
  });
  get("directList").addEventListener("click", async () => {
    if (directPhrase.problem) return message("directError", directPhrase.problem, true);
    const identity = directIdentity;
    const targets = get("directTargets");
    targets.replaceChildren();
    message("directError", "");
    try {
      const typed = directPhrase.value;
      const devices = await sync.offlineDevices(typed);
      if (identity !== directIdentity || !get("directBlock").open || typed !== directPhrase.value) return;
      clearTimeout(directTimeout);
      directTimeout = setTimeout(clearDirect, 60000);
      for (const { id, name, kind } of devices) {
        const label = [name, deviceKinds[kind], id.slice(0, 12)].filter(Boolean).join(" · ");
        const block = button(t("Block", "Zablokuj"), async () => {
          if (!window.confirm(t(
            `Block ${label}?\n${id}\n\nFleet will send the block over open direct connections now and to Connect when it returns. Downloaded files stay on the device.`,
            `Zablokować ${label}?\n${id}\n\nFlota wyśle blokadę przez otwarte połączenia bezpośrednie, a gdy Connect wróci, także do niego. Pobrane pliki zostaną na urządzeniu.`))) return;
          const phrase = directPhrase.value;
          clearDirect();
          try {
            await sync.blockDirectly(phrase, id);
            get("directBlock").open = false;
            update();
          } catch {
            message("directError", t("Couldn’t save the block. Check the Fleet passphrase and try again.",
              "Nie udało się zapisać blokady. Sprawdź frazę Floty i spróbuj ponownie."), true);
          }
        });
        block.className = "danger";
        targets.append(line(element("span", label), block));
      }
      if (!devices.length) targets.append(element("p", t("No other devices in this copy.", "W tej kopii nie ma innych urządzeń.")));
    } catch (e) {
      message("directError", e.status === 403 ? directPhrase.wrong :
        t("Couldn’t open the local copy of Fleet.", "Nie udało się otworzyć lokalnej kopii Floty."), true);
    }
  });

  function renderDirectBlock(id, fleet) {
    const identity = id && sync.offlinePhraseKind && [id, !!fleet, sync.offlinePhraseKind].join("/");
    if (identity !== directIdentity) {
      directIdentity = identity;
      get("directBlock").open = false;
      clearDirect();
    }
    get("directBlock").hidden = !identity;
    const name = key => {
      const label = fleet?.devices[key]?.name || fleet?.hosts.find(h => h.id === key)?.name;
      return label ? label + " · " + key.slice(0, 12) : key.slice(0, 12);
    };
    get("directProgress").replaceChildren(...(identity ? sync.directBlocks : []).map(({ target, confirmed, forwarded }) =>
      element("p", name(target) + " · " +
        (forwarded ? t("Blocked in Connect.", "Zablokowano w Connect.") :
          t("Waiting for Connect.", "Czeka na Connect.")) + " " +
        (confirmed.length ? t("Confirmed directly by: ", "Potwierdzenia od hostów: ") + confirmed.map(name).join(", ") :
          t("No direct confirmations.", "Brak bezpośrednich potwierdzeń.")))));
  }

  const pins = [];
  let setupHome = null;
  function renderFleet() {
    const pending = step === "pending" && !!sync.signIn;
    const id = pending ? sync.signIn.id : signedIn() ? sync.identity.id : null;
    const fleet = id && sync.fleet?.recipient === id ? sync.fleet : null;
    renderDirectBlock(!pending && id, fleet);
    renderReplacementAndBanners(fleet, pending);
    renderPairing(fleet);
    renderPhraseCheck(fleet);
    if (!flow.screen && !newFleet.page && !flow.resumedBlocked && sync.blockedPending) {
      flow.resumedBlocked = true;
      if (sync.blockedPending.confirmed === false) {
        openFlow("devask", { selected: sync.blockedPending, blockWaiting: true });
      } else {
        openFlow("blocked", { selected: sync.blockedPending });
      }
    }
    renderGuidance(!pending && shown === "guidance" ? fleet : null);
    const setup = !!id && !pending && !fleet && sync.needsFleetSetup;
    const operators = setup ? sync.devices.filter(d => d.operator && !d.blocked && d.approvedBy === id && d.services?.length)
      .map(({ id, services }) => ({ id, services, verified: sync.verifiedOperator(id, services) })) : [];
    // Polling must preserve edits, but never carry consent to a changed recipient or offer.
    const key = JSON.stringify([id, pending, setup, operators, fleet, !fleet && !!sync.passphraseChanged]);
    if (rememberIdentity !== id) {
      rememberIdentity = id;
      get("rememberFleet").checked = sync.autoUnlock;
    }
    if (key !== fleetKey) {
      fleetKey = key;
      message("unlockError", "");
      if (id && !fleet && !setup) showPhraseFields(unlockPhrase);
      else unlockPhrase.clear();
      // News about the computers must not take away words the person has just saved.
      if (newFleet.flow === "change" && !fleet) forgetNewFleet();
      if (setup) showNewFleet("");
      else if (newFleet.flow === "setup") forgetNewFleet();
      renderServers();
      get("lockTitle").hidden = setup;
      get("blockHint").hidden = true;
      get("lockedLostActions").hidden = setup || !id || !!fleet;
      get("noUnlockPhrase").hidden = setup;
      get("setupHost").hidden = !!operators.length || Hosts.managed;
      get("fleetSetup").hidden = !setup;
      for (const part of ["unlockField", "rememberChoice", "rememberHint"]) get(part).hidden = setup;
      get("fleetLocked").hidden = !id || !!fleet || (setup && !operators.length);
      get("unlockWithPhone").hidden = setup || !pending;
      if (fleet || setup) stopPhoneUnlock();
      get("addComputer").hidden = !fleet || pending;
      message("unlock", setup ? t("Continue", "Dalej") : t("Unlock Fleet", "Odblokuj Flotę"));
      get("fleetHosts").replaceChildren();
      pins.length = 0;
      setupHome = null;
      const tetCandidates = operators.filter(o => o.services.includes("tet"));
      for (const { id, services, verified } of operators) {
        const box = element("div");
        let check = null;
        if (verified) {
          const code = element("code", id);
          code.dir = "ltr";
          box.append(element("p", t("Verified computer", "Zweryfikowany komputer")), code);
        } else {
          check = element("input");
          check.type = "text";
          check.autocomplete = "off";
          check.spellcheck = false;
          const label = element("label", t(`Full Host ID · ${id.slice(0, 12)}…`,
              `Pełny Host ID · ${id.slice(0, 12)}…`));
          label.append(check);
          box.append(label);
        }
        const name = element("input");
        name.type = "text";
        name.autocomplete = "off";
        name.maxLength = 60;
        const title = element("label", t("Private computer name", "Prywatna nazwa komputera"));
        title.append(name);
        box.append(element("p", hostRoleSummary(services, { isHome: tetCandidates.length === 1 && services.includes("tet"), hasHome: tetCandidates.length > 1 })), title);
        const agents = services.includes("tools") ? roleSwitch(box, true, agentsHere) : null;
        get("fleetHosts").append(box);
        pins.push({ id, services, verified, check, name, agents });
      }
      if (tetCandidates.length > 1) {
        setupHome = element("select");
        setupHome.ariaLabel = tetHome;
        setupHome.append(option(t("Choose later", "Wybierz później"), ""));
        for (const candidate of tetCandidates) setupHome.append(option(candidate.id.slice(0, 12) + "…", candidate.id));
        setupHome.value = tetCandidates[0].id;
        get("fleetHosts").append(line(tetHome, setupHome));
      }
      if (operators.some(o => o.services.some(s => ["tet", "host", "tools", "storage"].includes(s)))) {
        get("fleetHosts").append(element("p", storageAccess));
      }
    }
    get("agentTabsChoice").hidden = !fleet || pending;
    get("agentTabs").checked = !!fleet && !pending && agentTabsAllowed(fleet);
    if (fleet) get("autoUnlock").checked = sync.autoUnlock;
    get("unlock").disabled = !id || (!!pollError && !sync.canUnlockLocal) || (setup && !pins.length);
  }

  let phoneUnlockAbort = null;
  function stopPhoneUnlock() {
    phoneUnlockAbort?.abort();
    phoneUnlockAbort = null;
    const box = get("phoneUnlockQr");
    if (box) {
      box.hidden = true;
      box.replaceChildren();
    }
  }
  get("unlockWithPhone").addEventListener("click", () => {
    const req = sync.createPhoneAddRequest();
    if (!req) return;
    stopPhoneUnlock();
    const controller = new AbortController();
    phoneUnlockAbort = controller;
    const box = get("phoneUnlockQr");
    const svg = qrSvg(req.payload, t("QR code to scan with your phone", "Kod QR do zeskanowania telefonem"));
    const back = button(t("Enter passphrase", "Wpisz frazę"), stopPhoneUnlock);
    back.className = "plain";
    const actions = element("div");
    actions.className = "actions";
    actions.append(back);
    box.replaceChildren(
      element("h3", t("Scan the code with your phone", "Zeskanuj kod telefonem")),
      svg,
      element("p", t("On your phone, open Settings → Fleet → Add a device. Face ID or fingerprint must be on for Fleet.",
        "W telefonie otwórz Ustawienia → Flota → Dodaj urządzenie. Telefon musi mieć włączone Face ID lub odcisk palca dla Floty.")),
      actions,
    );
    box.hidden = false;
    sync.acceptPhoneApproval(req.nonce, () => get("rememberFleet").checked, controller.signal).then(() => {
      if (controller.signal.aborted) return;
      stopPhoneUnlock();
      update();
    }, e => {
      if (controller.signal.aborted) return;
      stopPhoneUnlock();
      message("unlockError", unlockProblem(e) ??
        t("Couldn’t unlock Fleet with your phone. Try again or enter your passphrase.",
          "Nie udało się odblokować Floty telefonem. Spróbuj ponownie albo wpisz frazę."), true);
    });
  });

  get("unlock").addEventListener("click", async () => {
    const setup = !get("fleetSetup").hidden;
    if (setup) {
      const hosts = [];
      for (const { id, services, verified, check, name, agents } of pins) {
        if (!name.value.trim() && (verified || !check.value)) continue;
        if ((!verified && check.value.trim() !== id) || !name.value.trim()) {
          return message("status", t("Check the full Host ID and enter a private name.", "Sprawdź pełny Host ID i wpisz prywatną nazwę."), true);
        }
        hosts.push({
          id, name: name.value.trim(), services,
          roles: { home: false, agents: services.includes("tools") && !!agents?.checked },
        });
      }
      if (!hosts.length) return message("status", t("Verify at least one computer first.", "Najpierw zweryfikuj co najmniej jeden komputer."), true);
      const addedTet = hosts.filter(h => h.services.includes("tet"));
      const selectedHome = setupHome ? setupHome.value : null;
      const chosenHome = selectedHome === "" ? null
        : addedTet.some(h => h.id === selectedHome) ? selectedHome
        : addedTet.length === 1 ? addedTet[0].id : null;
      for (const host of hosts) host.roles.home = host.id === chosenHome;
      newFleet.hosts = hosts;
      message("status", "");
      return showNewFleet("save");
    }
    message("unlockError", unlockPhrase.problem, true);
    if (unlockPhrase.problem) return unlockPhrase.focus();
    const passphrase = unlockPhrase.value, remember = get("rememberFleet").checked;
    const key = fleetKey, changed = sync.passphraseChanged;
    let wrong = false;
    await run(async () => {
      renderFleet();
      if (key !== fleetKey || get("unlock").disabled || sync.fleet) return;
      await sync.unlockFleet(passphrase, remember);
      unlockPhrase.clear();
      if (remember && sync.moving) error = stillMoving;
    }, t("Unlocking Fleet…", "Odblokowuję Flotę…"), e => {
      wrong = e.status === 403 && e.code !== "unauthorized";
      return unlockProblem(e) ??
        t("Couldn’t unlock Fleet. Check your passphrase and connection.", "Nie udało się odblokować Floty. Sprawdź frazę i połączenie.");
    });
    if (wrong) {
      error = "";
      // The text above says that another device has just changed it.
      message("unlockError", !!changed === !!sync.passphraseChanged ? unlockPhrase.wrong : "", true);
      update();
    }
    if (wrong || !unlockPhrase.empty) unlockPhrase.focus();
  });
  get("autoUnlock").addEventListener("change", () => {
    const enabled = get("autoUnlock").checked;
    get("autoUnlock").checked = sync.autoUnlock;
    run(() => sync.setAutoUnlock(enabled));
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
      return t("The list of computers changed and was refreshed. Check your choices and try again.",
        "Lista komputerów się zmieniła i została odświeżona. Sprawdź wybór i spróbuj ponownie.");
    }
    if (e.status === 403) {
      return t("Access denied or the computer’s key changed. Verify the computer before trying again.",
        "Brak dostępu lub inny klucz. Sprawdź tożsamość komputera przed kolejną próbą.");
    }
    return t("Couldn’t pair. Check the connection and whether the computer is already linked.",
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
    destination(serviceNames.browser, t("Start on your computer and continue on your phone in the same live tab. Requires Linux x86-64.",
      "Zacznij na komputerze i kontynuuj na telefonie w tej samej otwartej karcie. Wymaga Linuksa x86-64."), () => terminal(true));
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

  function terminal(browser = false, computer = "") {
    pairPage(browser ? t("1 of 3 · Pair a remote browser", "1 z 3 · Połącz zdalną przeglądarkę")
      : t("1 of 3 · Get the Host ID", "1 z 3 · Skopiuj Host ID"),
      computer ? t(`Run this on ${computer} and sign in. Paste the full Host ID from its terminal here.`,
        `Na komputerze ${computer} uruchom polecenie i zaloguj się. Wklej tutaj pełny Host ID z terminala.`)
        : t("Run this on the other computer and sign in. Paste the full Host ID from its terminal here.",
          "Na wybranym komputerze uruchom polecenie i zaloguj się. Wklej tutaj pełny Host ID z terminala."));
    if (browser) pairPanel.append(element("p", t("It needs Linux x86-64 and should stay on. A computer that already runs Nostreka AI works too and keeps its threads and settings.",
      "Potrzebny jest Linux x86-64, najlepiej na stale włączonym komputerze. Może to być komputer, na którym działa już Nostreka AI. Jego wątki i ustawienia się nie zmienią.")));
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
        : t("Append --role agent for threads and agents only or --role tet for a dedicated Tet home.",
          "Dopisz --role agent, jeśli komputer ma służyć tylko do wątków i agentów, albo --role tet, jeśli ma być osobnym domem Teta.")),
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
    const hasAnyTet = fleet.hosts.some(h => h.services.includes("tet")) || fleet.unlistedHosts.some(h => h.services.includes("tet"));
    pairPage(local ? t("Add this computer", "Dodaj ten komputer") : t("2 of 3 · Check computer", "2 z 3 · Sprawdź komputer"),
      hostRoleSummary(services, { isHome: !hasAnyTet && services.includes("tet"), hasHome: hasAnyTet }));
    const name = element("input");
    name.type = "text";
    name.autocomplete = "off";
    name.maxLength = 60;
    const label = element("label", t("Private name", "Prywatna nazwa"));
    label.append(name);
    const code = element("code", id);
    code.dir = "ltr";
    code.setAttribute("aria-label", "Host ID");
    pairPanel.append(code, label, element("p", t("This computer and your other computers get access right away. On other web and phone sessions, unlock Fleet to reach it.",
      "Ten komputer i Twoje pozostałe komputery od razu dostaną dostęp. Na innych sesjach webowych i telefonach odblokuj Flotę, żeby z niego korzystać.")),
      element("p", t("Your devices connect directly on your local network or tailnet when they can, even if Connect is down.",
        "Twoje urządzenia łączą się bezpośrednio w sieci lokalnej lub tailnecie, gdy to możliwe, także podczas awarii Connect.")));
    const browserHosts = new Map();
    if (services.includes("browser")) {
      pairPanel.append(element("p", t("Remote tabs have their own sign-ins. Personal tabs stay yours until you invite an agent.",
        "Zdalne karty mają osobne logowania. Karty osobiste widzisz tylko Ty, dopóki nie zaprosisz agenta.")));
      pairPanel.append(element("p", t("Your installed Nostreka clients can view and control remote tabs. Choose which of your computers’ agents can use them.",
        "W zainstalowanej Nostrece możesz oglądać i przejmować zdalne karty. Wybierz, z których komputerów agenci mogą ich używać.")));
      if (!fleet.hosts.some(h => h.services.includes("browser"))) {
        for (const host of fleet.hosts.filter(h => h.services.includes("host") && !fleet.devices[h.id]?.household)) {
          browserHosts.set(host.id, roleSwitch(pairPanel, fleet.devices[host.id]?.browserAccess !== false, host.name));
        }
      }
      const current = fleet.hosts.find(h => h.services.includes("browser") && h.placement === "open");
      if (current) pairPanel.append(element("p", t(`New tabs keep opening on ${current.name}. You can change that later in Fleet.`,
        `Nowe karty nadal będą się otwierać na komputerze ${current.name}. Możesz to później zmienić we Flocie.`)));
    } else pairPanel.append(element("p", storageAccess));
    const browser = services.includes("host") && fleet.hosts.some(h => h.services.includes("browser"))
      ? roleSwitch(pairPanel, true, browserHere) : null;
    const agents = services.includes("tools") ? roleSwitch(pairPanel, true, agentsHere) : null;
    if (services.includes("host")) pairPanel.append(element("p", t(
      "This computer and your other linked computers can start agents and read threads on each other.",
      "Ten komputer i pozostałe połączone komputery będą mogły wzajemnie uruchamiać agentów i czytać wątki.")));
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
        if (services.includes("browser")) {
          pairPanel.append(element("p", t("After confirming, open your first HTTPS page here or use + next to Remote tabs.",
            "Po potwierdzeniu otwórz pierwszą stronę HTTPS tutaj lub użyj przycisku + obok zdalnych kart.")),
            button(t("New remote tab", "Nowa zdalna karta"), () => Nostreka.newRemoteTab(win())));
        }
        // The terminal setup of another computer has already offered it there.
        if (local && services.includes("host")) remoteTabsOffer(pairPanel, pairFleet, privateName, system);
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
    const localVerified = !!local && local.phrase === next.phrase;
    get("manualVerify").hidden = localVerified;
    message("localMatch", localVerified
      ? t("Verified locally on this computer · ", "Zweryfikowano lokalnie na tym komputerze · ") + next.id
      : local ? t("Local pairing phrase · ", "Lokalna fraza parowania · ") + local.phrase : "");
    get("approve").disabled = !!pollError || !next.phrase ||
      (!localVerified && (!get("matches").checked || get("operatorId").value.trim() !== next.id || !!local));
  }
  get("add").addEventListener("change", renderRequests);
  get("operatorId").addEventListener("input", renderRequests);
  get("approve").addEventListener("click", () => {
    const selected = request;
    run(() => {
      renderRequests();
      if (!selected || selected !== request || get("approve").disabled) return;
      return sync.approve(selected.id, { trustOperator: true, phrase: selected.phrase });
    }, t("Trusting operator…", "Zatwierdzam operatora…"), t("Couldn’t trust the operator. Check the request and the connection to that computer.", "Nie udało się zatwierdzić operatora. Sprawdź prośbę i połączenie z tym komputerem."));
  });

  const storageAccess = t("Computers running Tet, threads or tools can read and write Space files on all computers that store them.",
    "Komputery obsługujące Teta, wątki lub narzędzia mogą czytać i zapisywać pliki Spaces na wszystkich komputerach, które je przechowują.");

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
    return run(() => sync.saveFleetRoles(fleet, selection), undefined, e => e.code === "tet-contacts"
      ? t("Withdraw contacts with other people’s Tets before moving Tet home.",
        "Wycofaj kontakty z Tetami innych osób przed przeniesieniem domu Teta.")
      : e.status === 409
        ? t("Roles changed on another computer. Check them and try again.", "Role zmieniły się na innym komputerze. Sprawdź je i spróbuj ponownie.") : "");
  }

  let reviewedFleet, reviewedHosts;
  function renderRoleReview() {
    const ids = JSON.stringify([pairFleet?.hosts.map(h => h.id), pairFleet?.roles]);
    if (reviewedFleet === pairFleet && reviewedHosts === ids) return;
    const fleet = reviewedFleet = pairFleet;
    reviewedHosts = ids;
    const panel = get("hostRoles");
    panel.replaceChildren();
    const proposal = fleet?.roles?.proposal;
    const review = fleet?.roles?.reviewPeers;
    panel.hidden = !fleet?.roles?.error && !proposal && !review;
    if (review) {
      panel.append(element("h2", t("Link your computers?", "Połączyć komputery?")),
        element("p", t("Agents on each computer can start work and read threads on the others. You can turn this off for each computer in Fleet.",
          "Agenci na każdym z tych komputerów będą mogli uruchamiać zadania i czytać wątki na pozostałych. Możesz to wyłączyć dla każdego komputera we Flocie.")));
      const list = element("ul");
      for (const host of fleet.hosts.filter(h => review.includes(h.id) || fleet.roles.linkedPeers.includes(h.id)))
        list.append(element("li", fleet.devices[host.id]?.name ?? host.name));
      const decide = enabled => saveRoles(fleet, { reviewPeers: review, enabled });
      const accept = button(t("Link computers", "Połącz komputery"), () => decide(true));
      accept.className = "primary";
      panel.append(list, line(accept, button(t("Keep separate", "Nie łącz"), () => decide(false))));
    }
    if (fleet?.roles?.error) {
      panel.append(line(
        element("p", t("Couldn’t apply access to computers.", "Nie udało się zastosować uprawnień komputerów.")),
        button(t("Try again", "Spróbuj ponownie"), () => run(() => sync.reconcileRoles()))));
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
      home.append(option(t("Choose later", "Wybierz później"), ""));
      for (const host of homes) home.append(option(host.name, host.id));
      home.value = proposal.home || "";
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
        element("p", t(`Computers running Tet, threads or tools can read and write Space files on ${storage}.`,
          `Komputery obsługujące Teta, wątki lub narzędzia mogą odczytywać i zapisywać pliki Spaces na ${storage}.`)));
      panel.append(section);
    }
    panel.append(confirm);
  }

  function browserSync(device, body) {
    if (!sync.canApprove || !device.sidebar || device.here || device.operator || device.blocked) return;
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
    saveRoles(fleet, { host: worker.id, enabled });
  }

  function peerHint(status) {
    if (status === "ready") return "";
    if (status === "owner") return t("Only the Seszat owner can link this computer.",
      "Tylko właściciel Seszata może połączyć ten komputer.");
    if (status === "unmanaged") return t("Links are inactive. Start Seszat through Nostreka AI.",
      "Połączenia są nieaktywne. Uruchom Seszata przez Nostreka AI.");
    if (status === "update") return t("Links are inactive. Update and restart Nostreka AI.",
      "Połączenia są nieaktywne. Zaktualizuj i uruchom ponownie Nostreka AI.");
    return t("Link status unavailable.", "Stan połączeń niedostępny.");
  }

  function changeAgentTabs(fleet, toggle, hostId) {
    if (!fleet || sync.fleet !== fleet || !signedIn()) {
      toggle.checked = !toggle.checked;
      return;
    }
    try {
      setAgentTabsAllowed(fleet, hostId ? !toggle.checked : toggle.checked, hostId);
    } catch {
      toggle.checked = !toggle.checked;
      error = t("Couldn’t save agent tab permissions.", "Nie udało się zapisać uprawnień do kart agentów.");
      update();
    }
  }
  get("agentTabs").addEventListener("change", event => changeAgentTabs(pairFleet, event.target));

  function agentTabExclusions(body, fleet, hosts, group) {
    const agents = hosts.filter(h => h.services.includes("host") && !group.some(d => d.id === h.id && d.blocked));
    for (const host of agents) {
      const label = t("Exclude this computer from opening agent tabs automatically here", "Wyklucz ten komputer z automatycznego otwierania tutaj kart agentów");
      const toggle = roleSwitch(body, !agentTabsAllowed(fleet, host.id), agents.length > 1 ? label + " · " + host.name : label);
      toggle.dataset.focus = "agent-tabs:" + host.id;
      toggle.addEventListener("change", () => changeAgentTabs(fleet, toggle, host.id));
    }
  }

  const viewTabs = t("View and control remote tabs", "Podgląd i sterowanie zdalnymi kartami");
  function browserSwitch(body, fleet, id, checked, label) {
    const toggle = roleSwitch(body, checked, label);
    toggle.dataset.focus = "browser:" + id;
    toggle.addEventListener("change", () => {
      const enabled = toggle.checked;
      toggle.checked = !enabled;
      saveRoles(fleet, { browser: { peer: id, enabled } });
    });
  }

  // One remote browser serves every computer, so the offer ends with the first one.
  function remoteTabsOffer(body, fleet, name, os, online = true) {
    if (fleet.hosts.some(h => h.services.includes("browser"))) return;
    if (os === "macOS") {
      body.append(element("p", t("Remote tabs can’t run on a Mac. To use a Linux computer, choose Add computer → Remote browser.",
        "Zdalne karty nie działają na Macu. Aby użyć komputera z Linuksem, wybierz Dodaj komputer → Zdalna przeglądarka.")));
      return;
    }
    const row = line(info(t("Remote tabs", "Zdalne karty"), online
      ? t("Keep pages open here for you and your agents, on all your devices.",
        "Trzymaj tu otwarte strony dla siebie i agentów, na wszystkich urządzeniach.")
      : t("This computer is offline. Turn it on before you set them up.", "Ten komputer jest offline. Włącz go przed konfiguracją.")),
      button(t("Set up…", "Skonfiguruj…"), () => terminal(true, name)));
    row.lastChild.dataset.focus = "remote-tabs:" + name;
    body.append(row);
  }

  function accessRows(body, details, group, routes, names, peerNotes) {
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
            : device.operator ? browserHere : viewTabs;
          browserSwitch(body, fleet, device.id, meta?.browserAccess ?? !meta?.household, label);
        }
      }
    } else {
      const host = group.find(d => !d.blocked && fleetHost(d.id)?.services.includes("host") && !fleet.devices[d.id]?.household);
      if (host) remoteTabsOffer(body, fleet, names.get(host.id), group.map(d => fleet.devices[d.id]?.system).find(Boolean), host.online !== false);
    }
    agentTabExclusions(body, fleet, hosts, group);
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
    if (fleet.roles?.peer) for (const host of hosts.filter(h => h.services.includes("host"))) {
      if (group.some(d => d.id === host.id && d.blocked)) continue;
      const label = t("Link to my other computers", "Połącz z pozostałymi komputerami");
      const toggle = roleSwitch(body, host.roles?.peer === true, hosts.length > 1 ? label + " · " + host.name : label);
      toggle.dataset.focus = "peer:" + host.id;
      const note = element("small", peerHint());
      toggle.previousElementSibling.append(note);
      peerNotes.set(host.id, note);
      toggle.addEventListener("change", () => {
        const enabled = toggle.checked;
        toggle.checked = !enabled;
        saveRoles(fleet, { peer: host.id, enabled });
      });
    }
    const pathNames = {
      local: t("This computer", "Ten komputer"),
      lan: t("Local network (LAN)", "Sieć lokalna (LAN)"),
      tailnet: t("Tailnet", "Tailnet"),
      webrtc: t("Direct (WebRTC)", "Bezpośrednio (WebRTC)"),
      relay: t("Through Connect (relay)", "Przez Connect (przekaźnik)"),
    };
    const directHosts = hosts.filter(h => !group.some(d => d.id === h.id && d.blocked));
    for (const host of directHosts) {
      const settings = sync.directSettingsFor?.(host.id) ?? { enabled: true, custom: "" };
      const activePath = sync.directPaths?.[host.id];
      const directLabel = t("Direct connection (LAN and tailnet)", "Połączenie bezpośrednie (LAN i tailnet)");
      const toggle = roleSwitch(body, settings.enabled, directHosts.length > 1 ? directLabel + " · " + host.name : directLabel);
      toggle.dataset.focus = "direct:" + host.id;
      if (activePath && pathNames[activePath]) {
        const pathNote = element("small", t("Connection: ", "Połączenie: ") + pathNames[activePath]);
        toggle.previousElementSibling.append(pathNote);
      }
      toggle.addEventListener("change", () => {
        void sync.setDirectEnabled?.(host.id, toggle.checked);
      });
      const customInput = document.createElement("input");
      customInput.type = "text";
      customInput.autocomplete = "off";
      customInput.dir = "ltr";
      customInput.placeholder = "192.168.1.10:41234";
      customInput.value = settings.custom;
      customInput.setAttribute("aria-label", t("Custom address", "Własny adres"));
      customInput.addEventListener("change", () => {
        void sync.setDirectCustomAddress?.(host.id, customInput.value);
      });
      body.append(line(element("span", t("Custom address", "Własny adres")), customInput));
    }
    const operators = group.filter(d => d.operator);
    for (const [index, device] of operators.entries()) {
      const label = operators.length > 1 ? privateName(device) || t(`Installation ${index + 1}`, `Instalacja ${index + 1}`) : "";
      if (fleetHost(device.id)?.services.includes("browser")) {
        browserRow(body, details, device, label || names.get(device.id));
      } else if (!sync.isContactOnly(device.id)) releaseRow(body, details, device, names.get(device.id), label);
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
      }
    }
    const list = new Intl.ListFormat(locale);
    if (stores.size) body.append(line(t(`This computer can read and write Space files on ${list.format(stores)}.`,
      `Ten komputer może odczytywać i zapisywać pliki Spaces na ${list.format(stores)}.`)));
    if (readers.size) body.append(line(t(`${list.format(readers)} can read and write Space files here.`,
      `${list.format(readers)} mogą tu odczytywać i zapisywać pliki Spaces.`)));
  }

  // Only computers with one of these roles measure their load.
  const measured = ["host", "tet", "storage"];
  function showReading({ status, meters }, sample) {
    meters.replaceChildren(t("No reading", "Brak pomiaru"));
    if (!sample) {
      status.textContent = t("No reading", "Brak pomiaru");
      return;
    }
    const { sampledAt, cpuUtilization, totalMemoryBytes, availableMemoryBytes } = sample;
    const time = new Date(sampledAt).toLocaleTimeString(locale);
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
    if (rollout === null) message("rollout", t("Couldn’t check updates on your computers. Retrying…",
      "Nie udało się sprawdzić aktualizacji komputerów. Ponawiam próbę…"), true);
    if (!rollout) return;
    const { holder, busy, failures, failedBuilds } = rollout;
    const host = id => releases.get(id)?.name || t("Another computer", "Inny komputer");
    node.append(holder
      ? t(`${host(holder.id)} is updating to build ${holder.build}`, `${host(holder.id)} aktualizuje się do wersji ${holder.build}`) +
        (holder.online ? "" : t(" (offline)", " (offline)"))
      : busy ? t("A computer is updating", "Trwa aktualizacja komputera") : t("No updates in progress", "Brak trwających aktualizacji"));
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
      case "live-tabs": return t("Waiting until the open tabs are unused", "Oczekiwanie, aż nikt nie będzie używać otwartych kart");
      case "worker-unavailable": return t("Browser unavailable", "Przeglądarka niedostępna");
      case "incompatible-runtime": return t("Waiting for a compatible runtime", "Oczekiwanie na zgodne środowisko");
      case "No newer compatible release is available.": return t(reason, "Brak nowszej zgodnej wersji.");
      case "This host has no service registered by setup.":
        return t("This computer has no service registered by setup.", "Na tym komputerze nie zarejestrowano usługi.");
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
    if (failed) return t(`Build ${failed[1]} failed on another computer. Waiting for a newer release.`,
      `Wersja ${failed[1]} zawiodła na innym komputerze. Oczekiwanie na nowszą wersję.`);
    if (/^Build \d+ waits for the update slot, which another host holds\.$/.test(reason)) {
      return t("Waiting for another computer to finish updating", "Oczekiwanie na zakończenie aktualizacji innego komputera");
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
        const since = seconds => new Date(seconds * 1000).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });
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
      state.status = state.addons = state.addonError = state.readError = null;
    }
    const description = element("bdi");
    const feedback = element("small");
    feedback.setAttribute("role", "status");
    description.append(element("span"), feedback);
    const controls = element("div");
    controls.className = "actions";
    const row = line(description, controls);
    const addons = element("div");
    body.append(row, addons);
    let shownAddons;
    function renderAddons() {
      const key = JSON.stringify([state.addons, state.addonError]);
      if (shownAddons === key) return;
      shownAddons = key;
      const focused = addons.contains(document.activeElement) && document.activeElement.dataset.focus;
      addons.hidden = !state.addons?.length;
      addons.replaceChildren(line(element("strong", t("Add-ons", "Dodatki") + (label ? " · " + label : ""))));
      for (const addon of state.addons ?? []) {
        const toggle = roleSwitch(addons, addon.enabled, addon.name);
        const text = addonText(addon, t);
        const status = element("small", text.state);
        if (["failed", "invalid"].includes(addon.state)) status.className = "unavailable";
        toggle.previousElementSibling.append(status);
        if (text.access) toggle.previousElementSibling.append(element("small", text.access));
        if (state.addonError === addon.name) {
          const error = element("small", t("Couldn’t confirm the change. Check the connection and try again.",
            "Nie udało się potwierdzić zmiany. Sprawdź połączenie i spróbuj ponownie."));
          error.className = "unavailable";
          error.setAttribute("role", "alert");
          toggle.previousElementSibling.append(error);
        }
        toggle.dataset.focus = "addon:" + id + ":" + addon.name;
        toggle.disabled = addon.state === "invalid" && !addon.enabled;
        toggle.addEventListener("change", () => switchAddon(addon, toggle));
      }
      if (focused) addons.querySelector(`[data-focus="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    }
    async function switchAddon({ name }, toggle) {
      const enabled = toggle.checked;
      while (state.reading || state.switching) await (state.reading || state.switching).catch(() => {});
      if (state.pending || manageRoute(device) !== route) {
        toggle.checked = !enabled;
        return;
      }
      state.pending = true;
      state.addonError = shownAddons = null;
      try {
        state.switching = Hosts.switchAddon(route, name, enabled);
        state.addons = await state.switching;
      } catch {
        state.addonError = name;
      } finally {
        state.switching = null;
        state.pending = false;
        state.render();
      }
    }
    state.render = () => {
      renderAddons();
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
        state.reading = Hosts.hostStatus(route);
        const { update: status, addons } = await state.reading;
        if (state.route !== route) return;
        state.status = status;
        if (addons) {
          state.addons = addons;
          state.addonError = null;
        }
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
        if (operation === "rollback" && !window.confirm(t(`Roll back Nostreka AI on ${target}? It will restart.`,
          `Cofnąć aktualizację Nostreka AI na komputerze ${target}? Uruchomi się ponownie.`))) return;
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
          state.notice = t("Couldn’t confirm the request. Check the computer’s status.", "Nie udało się potwierdzić żądania. Sprawdź stan komputera.");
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
      let reading;
      for (const route of row.routes) {
        const note = route.service === "host" && row.peerNotes.get(route.host);
        if (reading && !note) continue;
        const sample = await sync.hostLoad(route.id).catch(() => null);
        if (controller.signal.aborted || fleet !== sync.fleet || rows !== readings || document.hidden ||
            shown !== "fleet" || get("roster").hidden) return;
        if (note) {
          note.textContent = peerHint(sample && (sample.peerStatus ?? "update"));
          note.hidden = !note.textContent;
        }
        if (sample?.sampledAt) reading ??= sample;
      }
      showReading(row, reading);
    }));
    if (rows === readings) get("refreshLoad").disabled = false;
  }
  get("refreshLoad").addEventListener("click", refreshLoad);

  const deviceKinds = {
    browser: t("Browser", "Przeglądarka"),
    mobile: t("Mobile app", "Aplikacja mobilna"),
    host: t("Computer", "Komputer"),
    "browser-host": serviceNames.browser,
    storage: t("Storage", "Magazyn plików"),
  };
  // Browser access of a session depends on its real type, so only the name can change.
  function deviceEditor(id, name, kind, session) {
    const box = element("div");
    box.className = "actions device-editor";
    box.dataset.id = id;
    const edit = button(t("Rename", "Zmień nazwę"), () => {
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
          if (box.isConnected) box.replaceWith(deviceEditor(id, meta.name, meta.kind, session));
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
      box.replaceChildren(nameLabel, ...(session ? [] : [typeLabel]), save, cancel);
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
    // Connect tracks the presence of hosts, not of browsers.
    const state = !active.length ? t("Blocked", "Zablokowano") : online ? "Online" : known.length ? "Offline" : "";
    const badge = element("small", state);
    badge.hidden = !state;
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

  // Blocking a lost device never waits for the passphrase, key rotation or another computer.
  // The account page sends the block. It gets only IDs, so the names stay here.
  function blockButton(label, name, devices, key) {
    const targets = devices.filter(d => !d.blocked && !d.unlisted && !d.here);
    if (!targets.length || devices.some(d => d.here)) return "";
    const ids = targets.map(d => d.id);
    const kindOf = d => deviceKinds[d.kind ?? pairFleet.devices[d.id]?.kind ?? (d.operator ? "host" : "browser")];
    const others = sync.devices.filter(d => !ids.includes(d.id) && !d.blocked);
    // After the conversion the owner's key is only in the vault, so no computer in the list is the owner.
    const vaulted = !sync.devices.some(d => d.id === pairFleet.owner);
    const issuer = ids.includes(pairFleet.owner);
    const lastManager = !vaulted && targets.some(d => d.manager) && !others.some(d => d.manager);
    const block = button(label, () => {
      const lines = [t(`Block ${name}?`, `Zablokować ${name}?`),
        targets.map(d => `• ${kindOf(d)} · ${d.id.slice(0, 12)}…`).join("\n")];
      if (issuer) lines.push(t(
        "Fleet was set up on this computer and it granted access to the others. Blocking it withdraws that access and can leave this Fleet without anyone to manage it. If you lost the computer, block it anyway.",
        "Na tym komputerze skonfigurowano Flotę i to on nadał dostęp pozostałym. Blokada cofnie ten dostęp i może zostawić Flotę bez możliwości zarządzania. Jeśli komputer zginął, i tak go zablokuj."));
      else if (lastManager) lines.push(t(
        "This is the last device that can manage the Fleet. After the block nobody will be able to change access. If you lost it, block it anyway.",
        "To ostatnie urządzenie, które może zarządzać Flotą. Po blokadzie nikt nie zmieni dostępu. Jeśli zginęło, i tak je zablokuj."));
      lines.push(t(
        "Hosts that are offline learn about the block when they reconnect. It doesn’t delete downloaded files or end connections set up without Connect.",
        "Hosty offline dowiedzą się o blokadzie, gdy znów się połączą. Blokada nie usunie pobranych plików ani nie zakończy połączeń ustawionych bez Connect."),
      t(`Next, confirm these IDs in your account at ${new URL(sync.origin).host}. You don’t need the Fleet passphrase.`,
        `Teraz potwierdź te identyfikatory na swoim koncie w ${new URL(sync.origin).host}. Fraza Floty nie jest potrzebna.`));
      if (window.confirm(lines.join("\n\n"))) openTab("devices", ids);
    });
    block.dataset.focus = key;
    block.className = "danger";
    return block;
  }

  // What the block has reached so far: the directory, each host, and the key for shared tabs.
  function blockProgress(devices, routes, names) {
    const blocked = devices.filter(d => d.blocked);
    if (!blocked.length) return "";
    const ids = blocked.map(d => d.id);
    const waiting = new Set(routes.filter(r => r.pending && ids.includes(r.device) && !ids.includes(r.host))
      .map(r => names.get(r.host) ?? deviceName(r.host, true)));
    const parts = [t("Blocked in Connect.", "Zablokowano w Connect.")];
    if (offline() || sync.routeError) parts.push(t("Can’t check which hosts confirmed it.", "Nie można sprawdzić, które hosty to potwierdziły."));
    else if (waiting.size) parts.push(t("Waiting for confirmation from: ", "Czeka na potwierdzenie od: ") + [...waiting].join(", ") + ".");
    else parts.push(t("No host is left to confirm it.", "Żaden host nie musi już tego potwierdzić."));
    if (blocked.some(d => d.sidebar)) parts.push(t("Shared tabs still use the old key. Removing the device changes it.",
      "Wspólne karty nadal używają starego klucza. Zmieni go usunięcie urządzenia."));
    return element("p", parts.join(" "));
  }

  function deviceDetails(device, routes, editors, renamed) {
    const { id, operator, blocked, here, manager, sidebar } = device;
    const kind = device.kind ?? pairFleet.devices[id]?.kind ?? (operator ? "host" : "browser");
    const name = privateName(device);
    const roles = [deviceKinds[kind], operator && "Operator", manager && t("Manage devices", "Zarządzanie urządzeniami"),
      sidebar && t("Tab access", "Dostęp do kart"), ...(fleetHost(id)?.services ?? []).map(s => serviceNames[s])];
    const box = element("div");
    box.append(line(info(name || deviceKinds[kind], roles.filter(Boolean).join(" · ")), deviceState([device])), element("code", id));
    if (device.unlisted) return box;
    if (!blocked && id !== renamed) box.append(editors.get(id) ?? deviceEditor(id, name, kind, device.session));
    for (const route of routes) {
      if (route.device !== id && route.host !== id) continue;
      const peer = deviceName(route.device === id ? route.host : route.device);
      const label = `${serviceNames[route.service]} ${route.device === id ? "←" : "→"} ${peer}`;
      if (route.pending) {
        box.append(line(element("bdi", label), element("small", t("Revocation pending", "Trwa cofanie dostępu"))));
      } else if (route.service !== "manage" && route.service !== "tools" && route.service !== "peer" &&
          route.service !== "browser" && !(route.service === "storage" && fleetHost(route.device))) {
        box.append(line(element("bdi", label), element("small", t("Granted", "Dostęp nadany"))));
      }
    }
    const block = blockButton(device.session ? t("Block session", "Zablokuj sesję") : t("Block only this device", "Zablokuj tylko to urządzenie"),
      name || deviceKinds[kind], [device], "block:" + id);
    if (block) box.append(block);
    if (sync.canApprove && !here && !device.session) {
      const target = deviceName(id);
      box.append(removeButton(t("Remove device", "Usuń urządzenie"),
        t(`Remove ${target} and the operators it approved? Downloaded data stays on the device.`,
          `Usunąć ${target} i zatwierdzonych przez to urządzenie operatorów? Pobrane dane pozostaną na urządzeniu.`), [device], "remove:" + id));
    }
    return box;
  }

  function computerRow(id, group, routes, names, editors, alike) {
    const fleet = pairFleet;
    const hosts = group.map(d => fleetHost(d.id)).filter(Boolean);
    const services = new Set(hosts.flatMap(h => h.services));
    const browser = group.find(d => !d.operator && !fleetHost(d.id));
    const here = group.some(d => d.here);
    const name = names.get(group[0].id);
    const meta = fleet.devices[id];
    const unnamed = browser && !meta?.name && !group.some(privateName);
    const roles = [
      unnamed ? here ? system : t("No name yet", "Jeszcze bez nazwy") :
        browser && (browser.kind === "mobile" ? deviceKinds.mobile : browserLabel),
      browser && !(unnamed && here) && fleet.devices[browser.id]?.system,
      services.has("host") && t("Runs agents", "Uruchamia agentów"),
      hosts.some(h => h.roles?.home) && tetHome,
      services.has("tools") && !services.has("host") && serviceNames.tools,
      services.has("browser") && serviceNames.browser,
      services.has("storage") && t("Stores Space files", "Przechowuje pliki Spaces"),
      meta?.household && sharedLabel,
      alike.has(name) && id.slice(0, 12) + "…",
      // A browser left open counts as active, so this isn't the last use by a person.
      browser?.lastUsed && !here && !group.some(d => d.online && !d.blocked) &&
        lastUse(browser.lastUsed, false, t("Last active ", "Ostatnio aktywna ")),
    ].filter(Boolean);
    const title = info(name, roles.join(" · "));
    if (here) {
      const tag = element("span", thisComputer);
      tag.className = "tag";
      title.firstChild.append(tag);
    }
    const measures = hosts.some(h => h.services.some(s => measured.includes(s)));
    const meters = element("small", measures ? t("No reading", "Brak pomiaru") : "");
    meters.className = "load";
    const kind = here ? "computer" : browser ? browser.kind || "browser" : services.has("storage") ? "storage" : "fleet";
    const details = disclosure(id, icon(kind), title, deviceState(group), meters);
    const body = element("div");
    body.className = "detail";
    const main = group.find(d => d.id === id) ?? browser ?? group[0];
    if (unnamed && !here) body.append(element("p", t("Connect knows only the ID of this browser. Give it a name here, or unlock Fleet there with the passphrase.",
      "Connect zna tylko identyfikator tej przeglądarki. Nadaj jej nazwę tutaj albo odblokuj na niej Flotę frazą.")));
    if (!main.blocked && !main.unlisted) body.append(editors.get(main.id) ??
      deviceEditor(main.id, unnamed ? "" : name, main.kind ?? fleet.devices[main.id]?.kind ?? (main.operator ? "host" : "browser"), main.session));
    body.append(blockProgress(group, routes, names));
    const peerNotes = new Map();
    accessRows(body, details, group, routes, names, peerNotes);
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
    for (const device of group) tech.append(deviceDetails(device, routes, editors, main.id));
    body.append(tech);
    const load = sync.services.filter(r => r.device === fleet.recipient && !r.pending &&
      measured.includes(r.service) && group.some(d => d.id === r.host && !d.blocked && d.online !== false));
    if (load.length && !offline() && !sync.routeError) {
      const status = element("small", t("Waiting for a reading…", "Czekam na pomiar…"));
      tech.append(status);
      readings.push({ routes: load, status, meters, peerNotes });
    }
    const block = blockButton(t("Block lost computer", "Zablokuj zgubiony komputer"), name, group, "block-computer:" + id);
    if (sync.canApprove) {
      const remove = removeButton(t("Remove computer", "Usuń komputer"),
        t(`Remove ${name} and all its devices, including any operators they approved? Downloaded data stays on the computer.`,
          `Usunąć komputer ${name} wraz ze wszystkimi urządzeniami i zatwierdzonymi przez nie operatorami? Pobrane dane pozostaną na komputerze.`), group, "computer:" + id);
      const actions = line(block, remove);
      actions.classList.add("end");
      if (remove.disabled) actions.prepend(element("small", group.some(d => d.manager)
        ? t("Fleet was set up here. Update Nostreka on this computer and unlock Fleet with the passphrase before removing it.",
          "Tu skonfigurowano Flotę. Zanim usuniesz ten komputer, zaktualizuj na nim Nostrekę i odblokuj Flotę frazą.")
        : t("Remove it from a computer without a protected space.", "Usuń go z komputera bez chronionej przestrzeni.")));
      body.append(actions);
    } else if (block) body.append(block);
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
      const box = info(serviceNames[service], caption || t("No computer", "Brak komputera"));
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
      const state = ok ? t("Available", "Dostępne") : working ? t("Partially available", "Częściowo dostępne") :
        hosts.length ? t("Unavailable", "Niedostępne") : t("Not set up", "Nie skonfigurowano");
      const status = element("small", state);
      status.prepend(icon(ok ? "ok" : "warning"));
      status.className = ok ? "working" : "unavailable";
      box.append(status);
      get("serviceStatus").append(box);
    }
  }

  function lastUse(time, showTime = false, label = t("Last used ", "Ostatnio używano ")) {
    const date = new Date(time);
    if (!Number.isFinite(time) || !Number.isFinite(date.getTime())) return t("Last use unknown", "Brak daty użycia");
    const clock = showTime ? date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) : "";
    const days = Math.max(0, Math.round((new Date().setHours(0, 0, 0, 0) - date.setHours(0, 0, 0, 0)) / 86400000));
    const when = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-days, "day");
    return label + when + (clock ? " · " + clock : "");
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
      const meta = pairFleet.devices[session.id];
      if (sync.browserSessions && !session.blocked && ["browser", "mobile"].includes(meta?.kind) &&
          pairFleet.hosts.some(h => h.services.includes("browser"))) {
        browserSwitch(body, pairFleet, session.id, meta.browserAccess === true, viewTabs);
      }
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
        t("Fleet still has this computer’s saved ID. Removing it won’t affect other computers.",
          "Flota wciąż ma zapisany identyfikator tego komputera. Jego usunięcie nie wpłynie na inne komputery."));
      const tech = disclosure("missing-" + host.id, technical);
      tech.append(element("code", host.id));
      title.append(tech);
      const row = line(icon("warning"), title);
      if (sync.canApprove) {
        const remove = button(t("Remove", "Usuń"), () => {
          if (window.confirm(t(`Remove the saved ID for ${host.name}? If this computer returns, you’ll need to pair it again.`,
            `Usunąć zapisany identyfikator komputera ${host.name}? Jeśli komputer wróci, trzeba będzie ponownie go sparować.`))) {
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

  let contacts, contactsFleet;
  function renderContacts() {
    if (contactsFleet !== pairFleet) {
      contactsFleet = pairFleet;
      showContacts(null);
    }
    get("contacts").hidden = !pairFleet || !pairFleet.hosts.some(h => h.services.includes("tet")) && !contacts;
  }
  function showContacts(list) {
    contacts = list;
    message("showContacts", list ? t("Refresh", "Odśwież") : t("Show contacts", "Pokaż kontakty"));
    message("contactsHint", !list ? t("People whose Tets can ask yours, and the ones you’re waiting for.", "Osoby, których Tety mogą pytać Twojego, i te, na których zgodę czekasz.")
      : list.length ? "" : t("No contacts", "Brak kontaktów"));
    get("contactList").replaceChildren(...(list ?? []).map(contact => {
      const name = contact.name || contact.peer.slice(0, 12) + "…";
      const title = info(name, contact.mutual ? t("Connected", "Połączono")
        : t("Waiting for the other person’s approval", "Czeka na zgodę drugiej osoby"));
      const tech = element("details");
      tech.append(element("summary", technical), element("code", contact.peer));
      title.append(tech);
      const withdraw = button(t("Withdraw", "Wycofaj"), () => {
        if (!window.confirm(t(`Withdraw the contact with ${name}? Your Tets won’t be able to ask each other anything. Answers already received stay. Connecting again needs new approval from both of you.`,
          `Wycofać kontakt z ${name}? Wasze Tety nie będą mogły się o nic pytać. Otrzymane odpowiedzi zostaną. Ponowne połączenie wymaga nowej zgody Was obojga.`))) return;
        const fleet = pairFleet;
        run(async () => {
          if (sync.fleet !== fleet) return;
          const left = await sync.withdrawContact(contact.id);
          if (sync.fleet === fleet) showContacts(left);
        });
      });
      withdraw.className = "danger";
      const item = element("li");
      item.append(line(title, withdraw));
      return item;
    }));
  }
  get("showContacts").addEventListener("click", () => {
    const fleet = pairFleet;
    run(async () => {
      if (!fleet || sync.fleet !== fleet) return;
      const list = await sync.contacts();
      if (sync.fleet === fleet) showContacts(list);
    }, t("Loading contacts…", "Wczytuję kontakty…"), e => [401, 403, 426, 429].includes(e.status) ? "" :
      t("Couldn’t load contacts. Check your connection and try again.", "Nie udało się wczytać kontaktów. Sprawdź połączenie i spróbuj ponownie."));
  });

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
        fleet.hosts.filter(h => h.services.includes("host")).map(h => agentTabsAllowed(fleet, h.id)),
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
    get("thisComputer").hidden = !fleet || reviewing;
    get("sessions").hidden = !fleet;
    get("hardware").hidden = !fleet && !devices.length;
    if (reviewing) get("addComputer").hidden = true;
    message("devicesTitle", fleet ? t("Computers", "Komputery") : t("Devices", "Urządzenia"));
    if (!fleet) {
      for (const device of devices) {
        const item = element("li");
        item.className = "row";
        item.append(element("code", device.id), deviceState([device]));
        list.append(item);
      }
    } else {
      const sessions = devices.filter(d => d.session);
      const groups = Map.groupBy(devices.filter(d => !d.session), d => d.computer);
      const names = new Map(sessions.map(d => [d.id, privateName(d) || t("Session", "Sesja")]));
      for (const [id, group] of groups) {
        const name = fleet.devices[id]?.name || group.map(privateName).find(Boolean) ||
          (group.some(d => d.operator) ? t("Computer", "Komputer") : browserLabel + " · " + id.slice(0, 6));
        for (const d of group) names.set(d.id, name);
      }
      // Two computers can share a name. Show their IDs, so nobody blocks the wrong one.
      const alike = new Set([...groups.values(), ...sessions.map(d => [d])].map(g => names.get(g[0].id)).filter((name, i, all) => all.indexOf(name) !== i));
      const routes = sync.services
        .filter(r => !fleet.unlistedHosts.some(h => h.id === r.host || h.id === r.device));
      if (reviewing) {
        // Removing, blocking and logging out can't wait for the choice of roles.
        for (const [id, group] of groups) {
          const name = names.get(group[0].id);
          const caption = [group.some(d => d.here) && thisComputer, alike.has(name) && id.slice(0, 12) + "…"];
          const title = info(name, caption.filter(Boolean).join(" · "));
          title.append(blockProgress(group, routes, names));
          const actions = element("div");
          actions.className = "actions";
          const block = blockButton(t("Block lost computer", "Zablokuj zgubiony komputer"), name, group, "block-computer:" + id);
          if (block) actions.append(block);
          if (sync.canApprove) {
            actions.append(removeButton(t("Remove computer", "Usuń komputer"),
              t(`Remove ${name} and all its devices, including any operators they approved? Downloaded data stays on the computer.`,
                `Usunąć komputer ${name} wraz ze wszystkimi urządzeniami i zatwierdzonymi przez nie operatorami? Pobrane dane pozostaną na komputerze.`), group, "computer:" + id));
          }
          const row = line(title, deviceState(group), actions);
          const item = element("li");
          item.append(row);
          list.append(item);
        }
        renderSessions(sessions, routes, editors);
      } else {
        renderStatus(names, devices, channels);
        for (const [id, group] of groups) list.append(computerRow(id, group, routes, names, editors, alike));
        showRollout();
        renderSessions(sessions, routes, editors);
      }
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
    control.hidden = action === "undo" && Hosts.usingConnect && !sync.hasVerifiedHosts;
    control.disabled = (action === "check" || action === "switch") && offline();
    message("assignment", {
      check: t("Check Connect access", "Sprawdź dostęp przez Connect"),
      switch: t("Use Connect after restart", "Użyj Connect po restarcie"),
      previous: t("Use previous assignments after restart", "Przywróć poprzednie przypisania po restarcie"),
      undo: t("Cancel change", "Anuluj zmianę"),
    }[action]);
    message("assignmentHint", {
      check: t("Link your assigned computers and Tet home first. Checking won’t change your settings.",
        "Najpierw połącz przypisane komputery i dom Teta. Sprawdzenie nie zmienia ustawień."),
      switch: t("Connect matches your current assignments.", "Connect ma dostęp do tych samych komputerów."),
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
      t("Check that the same computers and Tet home are online and accessible.",
        "Sprawdź, czy te same komputery i dom Teta są online i masz do nich dostęp."));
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
    if (sync.sidebar && sync.paused) return "resume";
    if (!sync.fleet || sync.fleet.recipient !== sync.identity.id) return "unlock";
    return "choose";
  }

  const hints = {
    protected: t("This profile contains a protected tab set. Sync can’t transfer its lock, so all browser sync is paused. Earlier copies may still be accessible on other computers.",
      "Ten profil zawiera chroniony zestaw kart. Synchronizacja nie przenosi jego blokady, dlatego cała synchronizacja przeglądarki jest wstrzymana. Wcześniejsze kopie mogą być nadal dostępne na innych komputerach."),
    devices: t("Connect this computer in Fleet.", "Połącz ten komputer we Flocie."),
    assignments: t("Check your computer assignments in Fleet before syncing.", "Przed synchronizacją sprawdź przypisania komputerów we Flocie."),
    unavailable: t("Sync is unavailable with the current configuration of computers.", "Obecna konfiguracja komputerów nie pozwala na synchronizację."),
    unlock: t("Unlock Fleet to choose what to sync.", "Odblokuj Flotę, żeby wybrać dane do synchronizacji."),
    choose: t("Choose what this computer shares with your other computers. Private windows, unsent drafts and saved sign-ins always stay here.",
      "Wybierz, co ten komputer ma współdzielić z pozostałymi. Prywatne okna, niewysłane szkice i zapisane logowania zawsze zostają tutaj."),
    pause: t("Pausing stops everything below on this computer.", "Wstrzymanie zatrzyma na tym komputerze wszystko poniżej."),
    resume: t("Your choices are saved. When you resume, changes made while paused will sync for everything turned on below. Turn off what you don’t want to send.",
      "Wybór jest zapisany. Po wznowieniu zsynchronizujemy zmiany z czasu przerwy dla wszystkiego, co jest poniżej włączone. Wyłącz to, czego nie chcesz wysyłać."),
    nothing: t("Choose what to sync, then resume.", "Wybierz, co synchronizować, a potem wznów."),
    waiting: t("Can’t reach Connect. Changes on this computer will wait and sync when the connection returns.",
      "Brak połączenia z Connect. Zmiany z tego komputera poczekają i zsynchronizują się, gdy połączenie wróci."),
  };
  const labels = {
    devices: t("Open Fleet", "Otwórz Flotę"),
    assignments: t("Show assignments", "Pokaż przypisania"),
    unlock: t("Unlock Fleet", "Odblokuj Flotę"),
    pause: t("Pause sync", "Wstrzymaj synchronizację"),
    resume: t("Resume sync", "Wznów synchronizację"),
  };

  function lastSync(kind) {
    const at = sync.synced[kind];
    return at ? t("Last synced: ", "Ostatnia synchronizacja: ") + new Date(at).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" })
      : t("No sync recorded yet", "Brak zapisanej synchronizacji");
  }

  function renderSync() {
    const current = syncStep();
    const paused = current === "protected" || current === "resume";
    const locked = current === "unlock" && sync.status === "unlock";
    const failing = locked || (current === "pause" && (offline() || !["off", "ready", "connecting"].includes(sync.status)));
    message("syncTitle", paused ? t("Sync paused", "Synchronizacja wstrzymana")
      : failing ? t("Sync isn’t working", "Synchronizacja nie działa")
      : current === "pause" ? sync.working ? t("Sync is on", "Synchronizacja włączona") : t("Checking sync…", "Sprawdzam synchronizację…")
      : t("Sync on this computer", "Synchronizacja na tym komputerze"));
    const setup = current === "unlock" && sync.needsFleetSetup;
    message("syncHint", setup ? t("Set up Fleet before syncing.", "Przed synchronizacją skonfiguruj Flotę.")
      : failing ? offline() ? hints.waiting : messages[sync.status] ?? hints.waiting
      : hints[current === "resume" && !sync.chosen ? "nothing" : current]);
    const control = get("sidebar");
    control.dataset.step = current;
    control.hidden = !labels[current] || (current === "resume" && !sync.chosen);
    control.disabled = current === "resume" && offline();
    control.classList.toggle("primary", current !== "pause");
    message("sidebar", setup ? t("Set up Fleet", "Skonfiguruj Flotę") : labels[current] || "");
    get("syncSettings").hidden = !sync.sidebar && current !== "choose";
    // Only adding something new needs Connect and an unlocked Fleet.
    const ready = ["choose", "pause", "resume"].includes(current) && !!sync.fleet && !offline();
    const unavailable = [];
    for (const [name, label] of Object.entries(syncChoices)) {
      const { enabled, saved } = sync.choice(name);
      const { granted, canGrant } = sync.access(name);
      const refused = name !== "tabs" && !enabled && !saved && sync.working && !granted && !canGrant;
      get(name + "Switch").checked = enabled;
      get(name + "Switch").disabled = !enabled && !saved && (!ready || refused);
      message(name + "Synced", enabled ? lastSync(name) : "");
      if (refused && ready) unavailable.push(label);
    }
    get("tabsMerge").hidden = sync.choice("tabs").enabled || sync.choice("tabs").saved;
    const waiting = !ready && Object.keys(syncChoices).some(name => get(name + "Switch").disabled);
    message("grantHint", unavailable.length ? unavailable.join(" · ") + " — " + t(
      "Grant access in Fleet on a computer that already syncs this data.",
      "Nadaj dostęp we Flocie na komputerze, który już synchronizuje te dane.")
      : !waiting || ["protected", "assignments", "unavailable"].includes(current) ? ""
      : !sync.fleet ? t("Unlock Fleet to turn on more.", "Odblokuj Flotę, żeby włączyć więcej.")
      : offline() ? t("You can turn on more when Connect is reachable.", "Więcej włączysz, gdy wróci połączenie z Connect.") : "");
  }

  get("sidebar").addEventListener("click", event => {
    const current = event.currentTarget.dataset.step;
    if (event.detail > 1 || current !== syncStep()) return;
    if (["devices", "unlock", "assignments"].includes(current)) {
      show("fleet");
      if (current === "unlock" && !get("unlockField").hidden && !get("fleetLocked").hidden) unlockPhrase.focus();
      if (current === "assignments") get("assignments").scrollIntoView({ block: "nearest" });
      return;
    }
    const recipient = sync.identity?.id;
    run(() => {
      if (!recipient || sync.identity?.id !== recipient || current !== syncStep()) return;
      if (current === "pause") return sync.pause();
      if (current === "resume" && !offline()) return sync.resume();
    }, t("Saving…", "Zapisuję…"));
  });

  for (const [name, title] of Object.entries(syncChoices)) {
    message(name + "Title", title);
    // A double click counts as one choice.
    get(name + "Switch").addEventListener("click", event => {
      if (event.detail > 1) event.preventDefault();
    });
    get(name + "Switch").addEventListener("change", () => {
      const enabled = get(name + "Switch").checked;
      const recipient = sync.identity?.id;
      run(() => {
        if (!recipient || sync.identity?.id !== recipient || !signedIn() || sync.choice(name).enabled === enabled) return;
        return sync.choose(name, enabled);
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
    reloadLimits = limits(get("usageLimits"), () => Hosts.broker("usageLimits"), signal, tet && (() => show("tet-usage")));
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

  let selectedComputer = "", requestedComputer;
  function selection(section) {
    const hosts = pairFleet?.hosts.filter(h => !sync.isContactOnly(h.id) && h.services.some(s => s === "host" || s === "tet")) ?? [];
    const locked = signedIn() && !pairFleet;
    const fleetOnly = Hosts.localAvailable && !Hosts.host.enabled && (locked || hosts.length > 0);
    const here = fleetOnly && hosts.find(h => pairFleet.devices[h.id]?.computer === pairFleet.recipient);
    const requested = Hosts.allHosts().find(h => h.environmentId === requestedComputer);
    if (requested?.routeId && pairFleet) selectedComputer = hostRoute(requested)?.host ?? "";
    if ((!signedIn() || pairFleet) && !hosts.some(h => h.id === selectedComputer)) selectedComputer = "";
    if (fleetOnly && !selectedComputer && !requestedComputer) selectedComputer = here?.id ?? hosts[0]?.id ?? "";
    const route = sync.services.find(r => r.service === "manage" && r.device === pairFleet?.recipient &&
      r.host === selectedComputer && !r.pending);
    const online = sync.devices.find(d => d.id === selectedComputer)?.online;
    const available = !Hosts.managed && Hosts.host.enabled && Hosts.host.ready;
    const key = JSON.stringify([section, Hosts.managed, selectedComputer, route?.id, locked, fleetOnly, selectedComputer ? online : available,
      selectedComputer && (offline() || sync.routeError), requestedComputer,
      section === "usage" && [available, sync.services.filter(r => r.service === "manage").map(r => [r.id, r.pending])]]);
    const choices = hosts.map(h => ({ id: h.id, name: h === here ? h.name + " · " + thisComputer : h.name }));
    if (!fleetOnly) choices.unshift({ id: "", name: thisComputer });
    return { hosts: choices, selectedComputer, key, route, allow };

    function allow(access, page, managementUnavailable) {
      get("managementSetup").hidden = fleetOnly || !!selectedComputer || available || Hosts.managed;
      get("managementFooter").hidden = true;
      if (locked) {
        access.append(button(t("Unlock Fleet", "Odblokuj Flotę"), () => {
          show("fleet");
          unlockPhrase.focus();
        }));
        if (fleetOnly) return message("managementHint", t("Unlock Fleet to manage this computer.",
          "Odblokuj Flotę, żeby zarządzać tym komputerem."));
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
        message("managementHint", t("Switch to computers from Connect to manage this computer.",
          "Przełącz się na komputery z Connect, żeby zarządzać tym komputerem."));
        access.append(button(t("This computer & Sync", "Ten komputer i Sync"), () => show("computer")));
        return;
      }
      if (selectedComputer && !route) {
        message("managementHint", t("Management access isn’t ready on this computer yet. Confirm your Fleet passphrase to refresh access.",
          "Dostęp do zarządzania tym komputerem nie jest jeszcze gotowy. Potwierdź frazę Floty, żeby odświeżyć dostęp."));
        const fleet = pairFleet;
        const refresh = button(t("Refresh access", "Odśwież dostęp"), () => run(() => {
          if (sync.fleet !== fleet) return;
          return sync.allowFleet({ recipient: fleet.recipient });
        }));
        refresh.className = "primary";
        refresh.disabled = offline();
        access.append(refresh);
        return;
      }
      message("managementHint", page.hint ?? "");
      get("managementFooter").hidden = false;
      if (route && (online === false || offline())) {
        message("managementStatus", t("Computer offline. Start Nostreka AI on it and check again.",
          "Komputer jest offline. Uruchom na nim Nostreka AI i sprawdź ponownie."));
        return;
      }
      if (route && sync.routeError) return managementUnavailable();
      return true;
    }
  }

  const { managedPages, renderManagement, closeManagement } = computerSettings({
    get, element, button, option, message, t, locale, show, selection, otherComputers,
    isShown: id => id === (shown === "integrations" ? "mcp" : shown),
    select(id) { requestedComputer = null; selectedComputer = id; },
    openPanel: (...args) => Hosts.providerPanel(...args),
    refreshLimits: () => reloadLimits?.(),
    openSignIn: url => Nostreka.openProviderSignIn(win(), url),
    microphone: { get: () => Services.prefs.getStringPref("nostreka.microphone", ""),
      set: label => label ? Services.prefs.setStringPref("nostreka.microphone", label) : Services.prefs.clearUserPref("nostreka.microphone") },
    copy: text => Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper).copyString(text),
    authorize(authorizationUrl, attempt) {
      const { authorize } = ChromeUtils.importESModule("resource:///modules/NostrekaSignIn.sys.mjs");
      return authorize(win(), () => ({ authorizationUrl }), attempt, Nostreka.openProviderSignIn, true);
    },
  });

  // Why local AI on this computer is not running, and what helps.
  function localProblem({ kind, detail }) {
    return {
      missing: t("Some files of Nostreka AI are missing on this computer. Install it again. Your threads stay.",
        "Na tym komputerze brakuje części plików Nostreka AI. Zainstaluj je ponownie. Wątki zostaną."),
      port: t(`Another program uses port ${detail}, which local AI needs. Close that program or restart the computer.`,
        `Inny program zajmuje port ${detail}, którego potrzebuje lokalne AI. Zamknij ten program albo uruchom komputer ponownie.`),
      shared: t(`Other accounts on this computer can change the folder ${detail}. Make it private, because local AI keeps your threads there.`,
        `Inne konta na tym komputerze mogą zmieniać folder ${detail}. Ogranicz dostęp do niego, bo lokalne AI trzyma tam Twoje wątki.`),
      folder: t(`Local AI can’t write to the folder ${detail}. Check its permissions.`,
        `Lokalne AI nie może zapisywać w folderze ${detail}. Sprawdź uprawnienia tego folderu.`),
      disk: t("The disk is full. Free some space.", "Dysk jest pełny. Zwolnij trochę miejsca."),
      service: t("The Nostreka AI service on this computer isn’t running. Start it or restart the computer.",
        "Usługa Nostreka AI na tym komputerze nie działa. Uruchom ją albo uruchom komputer ponownie."),
      stopped: t("Local AI stopped right after it started. If trying again doesn’t help, install it again. Your threads stay.",
        "Lokalne AI zatrzymało się zaraz po uruchomieniu. Jeśli ponowna próba nie pomoże, zainstaluj je ponownie. Wątki zostaną."),
      slow: t("Local AI stopped making progress during startup. This computer may be busy.",
        "Uruchamianie lokalnego AI utknęło. Komputer może być mocno obciążony."),
      client: t("The part of the browser that connects to local AI didn’t start. Restart the browser.",
        "Nie uruchomiła się część przeglądarki, która łączy się z lokalnym AI. Uruchom przeglądarkę ponownie."),
    }[kind] ?? t("Local AI didn’t start.", "Lokalne AI się nie uruchomiło.") + (detail ? " " + detail : "");
  }

  function renderLocalHost() {
    get("local").hidden = Hosts.managed;
    get("setupLocal").hidden = Hosts.managed || Hosts.host.enabled;
    void renderLimits();
    renderManagement();
    if (Hosts.managed) return;
    const { enabled, ready, setup } = Hosts.host;
    const problem = enabled && !ready && Hosts.host.problem;
    const reinstall = Hosts.canInstallLocalHost && ["missing", "stopped"].includes(problem?.kind);
    const loopback = Hosts.allHosts().some(owner => owner.loopback && owner.ready);
    const pair = sync.canSetupFleet && sync.localPair;
    get("install").hidden = Hosts.localAvailable && !reinstall;
    get("retryLocal").hidden = !problem || problem.kind === "missing";
    message("install", Hosts.localUpgradeRequired || !Hosts.canInstallLocalHost
      ? t("Open installation instructions", "Otwórz instrukcję instalacji")
      : reinstall ? t("Install again", "Zainstaluj ponownie")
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
    message("localHint", problem ? localProblem(problem) : Hosts.localUpgradeRequired
      ? t("Update Nostreka AI on this computer once from the terminal. Open the instructions to continue.", "Zaktualizuj Nostreka AI na tym komputerze z terminala. Otwórz instrukcję, żeby przejść przez tę jednorazową zmianę.")
      : !Hosts.localAvailable ? Hosts.canInstallLocalHost ? t("Runs threads and agents on this computer. You don’t need an account. The download is about 170 MB.",
        "Prowadzi wątki i uruchamia agentów na tym komputerze. Nie potrzebujesz konta. Pobieranie zajmie około 170 MB.") : ""
      : loopback ? t("Connected directly on this computer.", "Połączono bezpośrednio na tym komputerze.")
      : !enabled ? t("Enable Nostreka AI to run threads and agents here.", "Włącz Nostreka AI, żeby prowadzić tu wątki i uruchamiać agentów.")
      : setup ? t("This computer is already connected remotely.", "Ten komputer jest już połączony zdalnie.")
      : !ready ? t("Starting local AI… The first start can take a minute.", "Uruchamiam lokalne AI… Pierwsze uruchomienie może potrwać minutę.")
      : t("Running on this computer.", "Działa na tym komputerze."), !!problem);
  }
  async function refreshLocal() {
    await Hosts.refreshLocalHost();
    if (!controller.signal.aborted) renderLocalHost();
  }
  get("install").addEventListener("click", () => {
    if (Hosts.localUpgradeRequired || !Hosts.canInstallLocalHost) return openTab("install");
    run(() => Hosts.installLocalHost(!!Hosts.host.problem), t("Installing Nostreka AI…", "Instaluję Nostreka AI…"), e => e.needsLibatomic
      ? t("Nostreka AI needs the system library libatomic.so.1. Install libatomic1 (Debian, Ubuntu) or libatomic (Fedora) and try again.",
        "Nostreka AI potrzebuje biblioteki systemowej libatomic.so.1. Zainstaluj pakiet libatomic1 (Debian, Ubuntu) albo libatomic (Fedora) i spróbuj ponownie.")
      : t("Couldn’t download or install Nostreka AI. Check your connection and try again.",
        "Nie udało się pobrać lub zainstalować Nostreka AI. Sprawdź połączenie i spróbuj ponownie."));
  });
  get("retryLocal").addEventListener("click", () => Hosts.retryLocalHost());
  get("enableLocal").addEventListener("click", () => Hosts.enableLocalHost());
  get("disableLocal").addEventListener("click", () => run(() => Hosts.disableLocalHost()));
  get("link").addEventListener("click", () => {
    const name = get("localName").value.trim();
    if (!name) return get("localName").focus();
    const hostOnly = get("hostOnly").checked;
    run(async () => {
      await sync.startLocalPair(name, hostOnly);
      if (sync.localPair) openTab("localPair");
    }, t("Starting to pair this computer…", "Rozpoczynam parowanie tego komputera…"), t("Couldn’t start pairing. Check that this computer is online and isn’t already linked.", "Nie udało się rozpocząć parowania. Sprawdź, czy ten komputer jest online i nie został już połączony."));
  });
  get("openLocal").addEventListener("click", () => {
    if (sync.localPair) openTab("localPair");
  });
  get("cancelLocal").addEventListener("click", () => run(() => sync.cancelLocalPair()));

  let homesKey, pendingHome, homeReviewFleet, homeReviewKey;
  function clearHomeReview() {
    pendingHome = null;
    homeReviewFleet = null;
    homeReviewKey = undefined;
    get("homeReview").replaceChildren();
    get("homeReview").hidden = true;
  }
  function currentHomeReviewKey(fleet, currentHome) {
    return JSON.stringify([
      currentHome?.id ?? null,
      fleet.hosts.filter(h => h.services.includes("tools") && h.roles?.agents).map(h => h.id),
      sync.services.filter(r => !r.pending && ["tet", "guidance"].includes(r.service) && r.host === currentHome?.id).map(r => [r.id, r.device, r.service]),
    ]);
  }
  function renderHomes() {
    const fleet = pairFleet;
    const tetHosts = fleet && !fleet.roles?.proposal && !Hosts.managed && signedIn() && !sync.hasHomePin
      ? fleet.hosts.filter(h => h.services.includes("tet") && !sync.devices.some(d => d.id === h.id && d.blocked)) : [];
    const unlistedHome = fleet && !fleet.roles?.proposal && !Hosts.managed && signedIn() && !sync.hasHomePin
      ? fleet.unlistedHosts.find(h => h.roles?.home) : null;
    const currentHome = tetHosts.find(h => h.roles?.home) ?? unlistedHome ?? null;
    const showChoice = !!fleet && (tetHosts.length > 1 || (tetHosts.length === 1 && !currentHome) || !!unlistedHome);
    get("homeChoice").hidden = !showChoice;
    if (!showChoice) {
      homesKey = undefined;
      clearHomeReview();
      return;
    }
    const onlineOf = id => sync.devices.find(d => d.id === id)?.online !== false;
    if (pendingHome && (homeReviewFleet !== fleet || !tetHosts.some(h => h.id === pendingHome && onlineOf(h.id)) ||
        homeReviewKey !== currentHomeReviewKey(fleet, currentHome))) {
      clearHomeReview();
    }
    const key = JSON.stringify([fleet.owner, fleet.recipient, currentHome?.id, unlistedHome?.id,
      tetHosts.map(h => [h.id, h.name, onlineOf(h.id)])]);
    if (key !== homesKey) {
      homesKey = key;
      const pick = get("home");
      pick.replaceChildren();
      if (!currentHome) pick.append(option(t("Choose a Tet home…", "Wybierz dom Teta…"), ""));
      if (unlistedHome) {
        const item = option(unlistedHome.name + " · " + t("Missing from Connect", "Brak w Connect"), unlistedHome.id);
        item.disabled = true;
        pick.append(item);
      }
      for (const host of tetHosts) {
        const online = onlineOf(host.id);
        const item = option(online ? host.name : host.name + " · Offline", host.id);
        item.disabled = !online && host.id !== currentHome?.id;
        pick.append(item);
      }
      pick.value = currentHome?.id || "";
    }
    const sleeping = !!currentHome && !unlistedHome && !onlineOf(currentHome.id);
    message("homeHint", unlistedHome
      ? t(`${unlistedHome.name} is saved as Tet home, though it’s missing from Connect. The saved choice stays until you pick another computer.`,
        `Komputer ${unlistedHome.name} jest zapisany jako dom Teta, choć brakuje go w Connect. Zapisany wybór pozostaje bez zmian, dopóki nie wybierzesz innego komputera.`)
      : sleeping
        ? t(`${currentHome.name} is saved as Tet home and is currently offline. Sleeping computers keep their role.`,
          `Komputer ${currentHome.name} jest zapisany jako dom Teta i jest teraz offline. Uśpione komputery zachowują swoją rolę.`)
      : !currentHome
        ? t("No Tet home is selected. Choose one of your verified computers below.",
          "Nie wybrano domu Teta. Wybierz jeden ze zweryfikowanych komputerów poniżej.")
      : t(`Current Tet home: ${currentHome.name}.`, `Obecny dom Teta: ${currentHome.name}.`));
    const selected = get("home").value;
    get("chooseHome").disabled = offline() || !selected || selected === currentHome?.id ||
      !tetHosts.some(h => h.id === selected && onlineOf(h.id));
  }
  get("home").addEventListener("change", () => {
    clearHomeReview();
    renderHomes();
  });
  get("chooseHome").addEventListener("click", () => {
    const fleet = pairFleet;
    const id = get("home").value;
    if (!fleet || !id) return;
    const target = fleet.hosts.find(h => h.id === id && h.services.includes("tet"));
    if (!target) return;
    const previous = fleet.hosts.find(h => h.roles?.home) ?? fleet.unlistedHosts.find(h => h.roles?.home);
    if (!previous || previous.id === id) {
      clearHomeReview();
      saveRoles(fleet, { home: id });
      return;
    }
    run(async () => {
      if (sync.fleet !== fleet) return;
      const list = await sync.contacts().catch(e => {
        if (e.status === 426) return [];
        throw e;
      });
      if (controller.signal.aborted || sync.fleet !== fleet) return;
      const affected = list.filter(c => c.home !== id);
      const workers = fleet.hosts.filter(h => h.services.includes("tools") && h.roles?.agents);
      const clients = [...new Set(sync.services.filter(r => !r.pending && r.service === "tet" && r.host === previous.id)
        .map(r => deviceName(r.device, true)))];
      const guidance = [...new Set(sync.services.filter(r => !r.pending && r.service === "guidance" && r.host === previous.id)
        .map(r => deviceName(r.device, true)))];
      const box = get("homeReview");
      box.replaceChildren(
        element("strong", t(`Move Tet home from ${previous.name} to ${target.name}?`,
          `Przenieść dom Teta z ${previous.name} na ${target.name}?`)),
        element("p", t(`Memory, conversations, tasks, reminders, files, backups and host identity stay on ${previous.name} and are not copied automatically.`,
          `Pamięć, rozmowy, zadania, przypomnienia, pliki, kopie i tożsamość hosta pozostają na komputerze ${previous.name} i nie są kopiowane automatycznie.`)),
      );
      const details = element("ul");
      if (workers.length) details.append(element("li", t(`Tet will run agents from ${target.name} on: `,
        `Tet będzie uruchamiać agentów z ${target.name} na: `) + workers.map(h => h.name).join(", ")));
      if (clients.length) details.append(element("li", t(`Clients switching to ${target.name}: `,
        `Klienci przełączający się na ${target.name}: `) + clients.join(", ")));
      if (guidance.length) details.append(element("li", t(`Rules & Skills sync on ${previous.name} will stop for: `,
        `Synchronizacja Zasad i Umiejętności z ${previous.name} zatrzyma się dla: `) + guidance.join(", ")));
      if (details.childElementCount) box.append(details);
      if (affected.length) {
        box.append(element("p", t("Contacts with other people’s Tets depend on each person’s independent consent and host identity and are never moved silently. Withdraw them before moving Tet home:",
          "Kontakty z Tetami innych osób zależą od niezależnej zgody każdej osoby i tożsamości hosta i nigdy nie są przenoszone po cichu. Wycofaj je przed przeniesieniem domu Teta:")));
        const contactList = element("ul");
        for (const c of affected) {
          const label = (c.name || c.peer.slice(0, 12) + "…") + " · " +
            (c.mutual ? t("Connected", "Połączono") : t("Waiting for approval", "Czeka na zgodę"));
          contactList.append(element("li", label));
        }
        box.append(contactList);
      } else {
        box.append(element("p", t("No personal contacts with other people’s Tets are affected.",
          "Zmiana nie wpłynie na żadne kontakty osobiste z Tetami innych osób.")));
      }
      const confirm = button(t("Move Tet home", "Przenieś dom Teta"), () => {
        clearHomeReview();
        saveRoles(fleet, { home: id });
      });
      confirm.className = "primary";
      confirm.disabled = affected.length > 0;
      box.append(line(button(t("Cancel", "Anuluj"), clearHomeReview), confirm));
      pendingHome = id;
      homeReviewFleet = fleet;
      homeReviewKey = currentHomeReviewKey(fleet, previous);
      box.hidden = false;
    }, t("Checking connections and contacts…", "Sprawdzam połączenia i kontakty…"));
  });

  function hostRoute(owner) {
    if (!owner?.routeId || !pairFleet) return;
    const route = sync.services.find(r => r.id === owner.routeId && !r.pending &&
      r.device === sync.identity?.id && r.service === "host");
    if (fleetHost(route?.host)?.services.includes("host")) return route;
  }

  function hostLabel(owner) {
    if (owner === Hosts.host) return owner.name === owner.ownName ? thisComputer : owner.name + " · " + thisComputer;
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
      const description = owner.setup ? t("This computer is already connected remotely.", "Ten komputer jest już połączony zdalnie.") : (owner.denied
        ? (Hosts.managed || owner.account || owner.routeId ? t("Access denied", "Brak dostępu") : t("Pair again", "Sparuj ponownie"))
        : owner.ready ? "Online" : "Offline");
      const source = owner.routeId ? " · Connect" : owner !== Hosts.host ? " · " + owner.origin : "";
      block.append(label, element("p", description + source));
      if (owner !== Hosts.host && owner.ready && radio.checked && owner.projects.size > 1) {
        const pick = element("select");
        const project = element("label", t("Folder", "Folder"));
        const current = Hosts.projectFor(owner);
        if (!current) pick.append(option(t("Choose a folder…", "Wybierz folder…"), ""));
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
        row.append(button(t("Check again", "Sprawdź ponownie"), () => run(() => owner === Hosts.host && !owner.setup ? Hosts.retryLocalHost() : Hosts.connect(owner))));
      }
      if (!Hosts.managed && owner !== Hosts.host && !owner.routeId) {
        row.append(button(t("Forget", "Zapomnij"), () => {
          if (window.confirm(t(`Forget ${owner.name} on this computer? Its threads and running agents stay on that computer.`,
            `Zapomnieć ${owner.name} na tym komputerze? Wątki i uruchomieni agenci pozostaną na tamtym komputerze.`))) {
            run(() => Hosts.removeHost(owner), t("Removing computer…", "Usuwam komputer…"), t("Couldn’t remove the saved computer.", "Nie udało się usunąć zapisanego komputera."));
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
    const address = get("endpoint").value.trim();
    if (!key || !address) return message("status", t("Enter the HTTPS address and pairing key.", "Wpisz adres HTTPS i klucz parowania."), true);
    run(async () => {
      try {
        await Hosts.addHost(address, get("hostName").value, key);
        get("direct").open = false;
        get("credential").value = get("endpoint").value = get("hostName").value = "";
      } catch (e) {
        // A key works once, so a declined one is no longer worth keeping.
        if (e.status === 401 || e.status === 403) get("credential").value = "";
        error = e.status === 401 || e.status === 403 ? t("The computer declined this key. Request a new one.", "Komputer odrzucił ten klucz. Poproś o nowy.")
          : t("Couldn’t connect. Check the HTTPS address, the key and the computer’s permissions.", "Nie udało się połączyć. Sprawdź adres HTTPS, klucz i uprawnienia komputera.");
      }
    }, t("Checking computer…", "Sprawdzam komputer…"));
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

  const holdsSecret = root => Array.from(root.querySelectorAll('input[type="password"]')).some(field => field.value);
  let integrationKey, integrationSession, integrationAccount;
  async function renderIntegrations() {
    const access = modelAccess();
    const account = JSON.stringify(access);
    // A typed secret stays while the person looks elsewhere or Tet reconnects.
    if (access && account === integrationAccount && holdsSecret(get("integrationList"))) return;
    integrationAccount = account;
    const focus = contextForTab()?.integrationId;
    const key = shown !== "integrations" ? null : JSON.stringify([access, focus, Hosts.catalog?.available,
      Hosts.catalog?.spaces?.map(({ id, name, archived, parentId }) => [id, name, archived, parentId])]);
    if (key === integrationKey) return;
    integrationKey = key;
    integrationSession?.abort();
    const root = get("integrationList");
    root.replaceChildren();
    if (!key) return;
    integrationSession = new AbortController();
    const signal = AbortSignal.any([controller.signal, integrationSession.signal]);
    if (await noTet(root, access, signal, () => { integrationKey = undefined; renderIntegrations(); })) return;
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

  // Why Tet's settings can't be shown and what helps. An empty section would look as if there was nothing to set.
  async function noTet(root, access, signal, retry) {
    if (access?.homeEnvironmentId && Hosts.catalog?.available) return false;
    const { tetProblem, tetUnreachable } = await import("./tet-settings.js");
    if (signal.aborted) return true;
    const fleet = button(sections.fleet, () => show("fleet"));
    if (!access) {
      root.append(tetProblem(t("Fleet is locked", "Flota jest zablokowana"),
        t("Unlock it to see and change what belongs to Tet.", "Odblokuj ją, żeby zobaczyć i zmienić to, co należy do Teta."), fleet));
    } else if (Hosts.managed) {
      root.append(element("p", t("Settings are managed externally.", "Ustawieniami zarządza administrator.")));
    } else if (access.homeEnvironmentId || sync.tetRouteId || pairFleet?.hosts.some(h => h.services.includes("tet"))) {
      root.append(tetUnreachable(retry));
    } else {
      root.append(tetProblem(t("Tet has no home yet", "Tet nie ma jeszcze domu"),
        t("Turn on Nostreka AI on this computer, or add the computer where Tet runs in Fleet.",
          "Włącz Nostreka AI na tym komputerze albo dodaj we Flocie komputer, na którym działa Tet."),
        button(sections.computer, () => show("computer")), fleet));
    }
    return true;
  }

  let tetKey, tetSession, tetUsage = false, memory, memoryAccess, pageRevision;
  async function renderTet() {
    const access = modelAccess();
    const visible = shown === "tet" || searching;
    // What Tet remembers leaves the screen with the access to it, and follows what Tet does with a correction.
    const pages = document.querySelector("dialog.memory-pages");
    if (pages && memoryAccess !== JSON.stringify(access)) pages.close();
    else if (pages && pageRevision !== Hosts.catalog?.pageRevision) memory.refreshMemory?.();
    pageRevision = Hosts.catalog?.pageRevision;
    const key = visible ? JSON.stringify([access, Hosts.catalog?.available, sync.tetRouteId, pairFleet?.hosts.length]) : null;
    if (key === tetKey) return;
    tetKey = key;
    tetSession?.abort();
    const root = get("tetSettings");
    root.replaceChildren();
    if (!key) return;
    tetSession = new AbortController();
    const signal = AbortSignal.any([controller.signal, tetSession.signal]);
    if (await noTet(root, access, signal, () => { tetKey = undefined; renderTet(); })) return;
    const [{ tetSettings }, loaded] = await Promise.all([import("./tet-settings.js"), import("./memory.js")]);
    if (signal.aborted) return;
    memory = loaded;
    const call = (method, params) => {
      signal.throwIfAborted();
      return Hosts.broker(method, { ...access, params });
    };
    root.append(tetSettings({ call, usage: tetUsage,
      openMemory() {
        memoryAccess = JSON.stringify(access);
        memory.showMemory({ call: (method, params = {}) => Hosts.broker(method, { ...access, params }),
          open: ref => Nostreka.openMemorySource(win(), ref) });
      } }));
    tetUsage = false;
  }

  let autonomyKey, autonomySession;
  async function renderAutonomy() {
    const access = modelAccess();
    const visible = shown === "autonomy" || searching;
    const key = visible ? JSON.stringify([access, Hosts.catalog?.available, sync.tetRouteId, pairFleet?.hosts.length,
      Hosts.catalog?.spaces?.map(({ id, name, archived, parentId }) => [id, name, archived, parentId])]) : null;
    if (key === autonomyKey) return;
    autonomyKey = key;
    autonomySession?.abort();
    const root = get("autonomySettings");
    root.replaceChildren();
    if (!key) return;
    autonomySession = new AbortController();
    const signal = AbortSignal.any([controller.signal, autonomySession.signal]);
    if (await noTet(root, access, signal, () => { autonomyKey = undefined; renderAutonomy(); })) return;
    const { autonomySettings } = await import("./autonomy-settings.js");
    if (signal.aborted) return;
    const call = (method, params) => {
      signal.throwIfAborted();
      return Hosts.broker(method, { ...access, params });
    };
    root.append(autonomySettings({ call, spaces: Hosts.catalog.spaces }));
  }

  let signInsKey, signInsSession;
  async function renderSignIns() {
    const fleet = signedIn() && !offline() && !Hosts.managed ? sync.fleet : null;
    const browsers = shown !== "integrations" || !fleet ? [] : fleet.hosts
      .filter(h => h.services.includes("browser")).map(({ id, name }) => ({ id, name }));
    const key = JSON.stringify(browsers);
    if (key === signInsKey) return;
    signInsKey = key;
    signInsSession?.abort();
    signInsSession = new AbortController();
    const signal = AbortSignal.any([controller.signal, signInsSession.signal]);
    const root = get("signInList");
    root.replaceChildren();
    if (!browsers.length) return;
    const { signIns } = await import("./sign-ins.js");
    if (!signal.aborted) signIns(root, { browsers, signal,
      call: (id, action, target) => sync.browserAdmin(sync.fleet, id, action, target) });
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

  const effortOf = target => {
    const control = catalogEntry(target)?.controls.find(c => c.reasoning);
    const value = target.options.find(o => o.id === control?.id)?.value;
    return value ? efforts[value] || value : "";
  };

  // The header lists the models being edited, so it never shows the result of another policy.
  function describeTier(level) {
    const tier = draft?.policy.classes[level];
    const targets = tier?.targets ?? editor.tiers.find(row => row.complexity === level)?.alternatives ?? [];
    const root = get("tiers").querySelector(`[data-models="${level}"]`);
    root.replaceChildren(...(tier?.enabled === false ? [element("strong", t("Disabled", "Wyłączony"))] :
      targets.length ? targets.map(target => {
        const row = element("div");
        row.append(element("strong", target.model), element("small", effortOf(target)));
        return row;
      }) : [element("strong", t("No models", "Brak modeli"))]));
  }

  function modelFeedback() {
    levels.forEach(describeTier);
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
      row.append(modelChoice(t("Model · harness", "Model · narzędzie"), modelId(entry ?? target),
        Array.from(editor.models, ([id, m]) => [id, m.slug + " · " + m.harness]), id => {
          const model = editor.models.get(id);
          // Keep the effort and other choices the new model also has.
          const options = target.options.filter(({ id, value }) => model.controls.some(c => c.id === id &&
            (c.type === "boolean" ? typeof value === "boolean" : c.options.some(o => o.id === value))));
          targets[index] = { ...targetFor(model), options };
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
      const remove = button(t("Remove", "Usuń"), () => {
        targets.splice(index, 1);
        redraw(Math.min(index, targets.length - 1));
      });
      remove.setAttribute("aria-label", remove.textContent + " · " + target.model);
      row.append(remove);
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
    const { tiers, families, hosts, revision, measured } = editor;
    const list = get("tiers");
    list.replaceChildren();
    for (const level of levels) {
      const tier = tiers.find(row => row.complexity === level);
      const preview = element("div");
      preview.className = "tier-preview";
      const selection = element("div");
      selection.dataset.models = level;
      const limits = element("div");
      const shown = new Set();
      for (const { modelFamily, headroom } of measured && tier?.alternatives || []) {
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
    levels.forEach(describeTier);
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
        host.override ? t("Uses its own models", "Używa własnych modeli") + (host.policy ? ": " +
          [...new Set(Object.values(host.policy.classes).flatMap(c => c.enabled ? c.targets.map(target => target.model) : []))].join(", ") : "") :
        host.revision !== revision ? t("Sync pending", "Czeka na synchronizację") :
        revision ? t("Uses the shared models", "Używa wspólnych modeli") : t("Automatic defaults", "Ustawienia domyślne")));
      row.append(label);
      const actions = element("div");
      actions.className = "actions";
      if (host.override && host.policy && draft) actions.append(button(t("Use on all computers", "Użyj na wszystkich"), () => {
        draft.policy = structuredClone(host.policy);
        draft.policy.boostedFamilies ??= [];
        draft.dirty = true;
        drawModels();
        get("saveModels").focus();
      }));
      if (host.override && revision) actions.append(button(t("Switch to shared", "Przejdź na wspólne"),
        () => saveModels({ environmentId: host.environmentId, hostRevision: host.revision, expectedRevision: revision })));
      if (actions.childElementCount) row.append(actions);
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
      message("modelStatus", t("Connect to Tet or choose an online computer for threads.",
        "Połącz się z Tetem lub wybierz dostępny komputer do wątków."));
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
    // A computer with its own policy measures its own models, not the ones edited here.
    const measured = !live?.length || !hosts.some(h => h.environmentId === owner.environmentId && h.override);
    editor = { ...settings, access, scope, tiers, seedTiers, hosts, models, aliases, families, measured };
    if (settings && !missingPreview) {
      draft = pendingDraft?.scope === scope ? pendingDraft : startDraft();
      pendingDraft = null;
    }
    const name = live?.length ? hostLabel(owner) : settings?.host;
    message("modelHost", measured && name ? t("Headroom measured on ", "Zapas zmierzony na: ") + name : "");
    message("modelStatus", !settings ? t("Editing unavailable. Check your connection and access to Tet.",
      "Edycja niedostępna. Sprawdź połączenie i dostęp do Teta.") :
      missingPreview ? t("Couldn’t load the initial Auto settings. Select Refresh to try again before editing.",
        "Nie udało się wczytać początkowych ustawień Auto. Przed edycją wybierz Odśwież, żeby spróbować ponownie.") :
      !models.size ? t("Connect a provider to add models.", "Połącz się z dostawcą, żeby dodać modele.") :
      !tiers.length ? t("Preview unavailable.", "Podgląd niedostępny.") : "");
    message("tierHint", t("Auto rotates between a tier’s models and picks those with more headroom more often.",
      "Auto wybiera na zmianę spośród modeli poziomu, częściej te z większym zapasem.") + (measured ? " " +
      t("At 100%, the limit lasts until it resets. A dash means it’s used up.",
        "Przy 100% limit wystarczy do odnowienia. Kreska oznacza, że się skończył.") : ""));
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

  // What only the person can finish, by section. The list of sections marks it with a dot. Names of computers
  // appear only while Fleet is unlocked, and a locked Fleet asks for nothing that needs it.
  const waiting = {
    fleet() {
      if (sync.status === "denied") return t("Sign in again", "Zaloguj się ponownie");
      if (sync.signIn) return t("Finish signing in", "Dokończ logowanie");
      if (signedIn() && sync.replacement && !sync.replacementDismissed) {
        return sync.replacement.restored
          ? t("The previous Fleet was restored on your account", "Na Twoim koncie przywrócono poprzednią Flotę")
          : t("A new Fleet was started on your account", "Na Twoim koncie założono nową Flotę");
      }
      if (!get("add").hidden) return t("A computer asks for access", "Komputer prosi o dostęp");
      if (signedIn() && !pairFleet && sync.needsFleetSetup) return t("Finish setting up Fleet", "Dokończ konfigurację Floty");
      if (pairFleet && !get("hostRoles").hidden) return get("hostRoles").querySelector("h2, p")?.textContent;
      if (sync.passphraseChanged) return t("Enter the new Fleet passphrase", "Wpisz nową frazę Floty");
      if (pairFleet && sync.passphraseUnsure) return t("Check if the passphrase changed", "Sprawdź, czy fraza się zmieniła");
      if (pairFleet && sync.tabsNeedPhrase) return t("Let agents use the tabs you share", "Pozwól agentom korzystać z udostępnionych kart");
      if (pairFleet && sync.phraseCheck.due) return t("Check your Fleet passphrase", "Sprawdź frazę Floty");
    },
    integrations() {
      const rows = modelAccess()?.homeEnvironmentId ? Hosts.catalog?.integrationSignIns ?? [] : [];
      if (rows.length) return t("Sign-in needed: ", "Wymaga logowania: ") + rows.map(row => row.name).join(", ");
    },
    providers() {
      const manageable = owner => owner.routeId
        ? pairFleet && sync.services.some(r => r.service === "manage" && r.host === hostRoute(owner)?.host && !r.pending) : owner === Hosts.host;
      const rows = Hosts.allHosts().filter(owner => owner.ready && owner.signIn?.length && manageable(owner));
      if (rows.length) return t("Sign-in needed: ", "Wymaga logowania: ") +
        rows.map(owner => owner.signIn.join(", ") + " · " + hostLabel(owner)).join("; ");
    },
  };
  const here = t("Applies to this computer.", "Dotyczy tego komputera.");
  let access = "";
  function update() {
    // Locking Fleet or signing out ends the session that the typed secrets belong to.
    const next = signedIn() ? sync.identity.id + (sync.fleet || sync.localUnlocked ? ":unlocked" : "") : "";
    if (!next.startsWith(access)) clearSecrets();
    access = next;
    // Without an account, these two stay on the computer itself.
    const alone = !signedIn() && !Hosts.catalog?.homeEnvironmentId;
    for (const id of ["models", "guidance"]) get("panel-" + id).querySelector(".scope p").textContent = alone ? here : scopes[id];
    renderEnrollment();
    renderFleet();
    renderRequests();
    renderDevices();
    renderContacts();
    renderAssignments();
    renderSync();
    renderLocalHost();
    renderHomes();
    renderModels();
    renderTet();
    renderAutonomy();
    renderIntegrations();
    renderSignIns();
    renderLibrary();
    renderScheduledTasks();
    for (const id of Object.keys(sections)) mark(id, waiting[id]?.());
    const warning = error || pollError || (sync.pairingError || sync.routeError
      ? t("A computer couldn’t connect. Check its address and access in Connect.", "Nie udało się połączyć z komputerem. Sprawdź jego adres i dostęp w Connect.") : "");
    const local = sync.localUnlocked && t("Only access to this computer is unlocked.",
      "Odblokowano tylko dostęp do tego komputera.");
    if (!busy) message("status", warning || done || local || messages[sync.status] || "", !!warning);
  }
  function refreshHosts() {
    renderServers();
    update();
  }
  function clearSecrets() {
    clearDirect();
    for (const root of [...panels, confirming]) {
      for (const field of root.querySelectorAll('input[type="password"]')) field.value = "";
    }
    for (const field of [confirmPhrase, unlockPhrase, reminder]) field.clear();
    forgetNewFleet();
    if (!sync.connected && !sync.signIn && flow.screen) closeFlow();
  }
  function open(panel) {
    shown = panel;
    if (panel) get("panel-" + panel).prepend(get("status"));
    get("account").open = false;
    if (!busy) error = done = "";
    if (panel === "integrations") {
      signInsKey = undefined;
      if (!holdsSecret(get("integrationList"))) integrationKey = undefined;
    }
    if (panel === "guidance") libraryTab(false);
    if (panel === "autonomy") autonomyKey = undefined;
    if (["computer", "integrations"].includes(panel) || Object.hasOwn(managedPages, panel)) refreshLocal();
    update();
    if (panel === "fleet") {
      refreshLoad();
      // A Fleet left open can still have the previous passphrase's fields.
      if (sync.fleet && !sync.passphraseUnsure) sync.phraseKind();
    }
    clearTimeout(timer);
    poll();
  }
  function showContext() {
    requestedComputer = contextForTab()?.providerEnvironmentId;
    if (requestedComputer) selectedComputer = "";
    open(shown);
  }
  window.addEventListener("nostreka-settings-context", showContext);
  // A link can lead to one part of a section. The parts load on their own, so keep the place until they settle
  // or the person moves.
  let place;
  const settled = new ResizeObserver(() => place?.scrollIntoView({ block: "start" }));
  function leave() {
    place = null;
    settled.disconnect();
  }
  for (const type of ["wheel", "pointerdown", "keydown"]) window.addEventListener(type, leave, { capture: true, passive: true });
  function goTo(part, panel) {
    leave();
    if (panel === "fleet" && part === "browser" && pairFleet && pairPanel.hidden && !Hosts.managed) {
      if (!pairFleet.hosts.some(h => h.services.includes("browser"))) return terminal(true);
      const access = get("roster").querySelector(`[data-focus="browser:${CSS.escape(pairFleet.recipient)}"]`);
      if (access) {
        access.closest("details").open = true;
        access.focus();
        access.scrollIntoView({ block: "center" });
      }
      return;
    }
    place = part && get("panel-" + panel)?.querySelector(`[data-subcategory="${part}"]`);
    if (!place) return;
    settled.observe(get("panel-" + panel));
    const title = place.querySelector("h2") ?? place;
    title.tabIndex = -1;
    title.focus({ preventScroll: true });
  }
  document.addEventListener("paneshown", ({ detail: { category, subcategory } }) => {
    searching = category === "paneSearchResults";
    const name = document.querySelector(`#categories > [view="${CSS.escape(category)}"]`)?.textContent.trim();
    document.title = [t("Settings", "Ustawienia"), name].filter(Boolean).join(" › ");
    if (searching) { renderTet(); renderAutonomy(); return; }
    const panel = Object.keys(sections).find(id => viewOf(id) === category);
    if (panel === "tet" && subcategory === "usage") {
      tetUsage = true;
      tetKey = undefined;
    }
    open(panel);
    goTo(subcategory, panel);
  });
  function resumePolling() {
    if (controller.signal.aborted) return;
    clearTimeout(timer);
    if (document.hidden) {
      clearDirect();
      checkController?.abort();
      stopMovePoll();
      stopFreshPoll();
      stopBlockPoll();
      return;
    }
    if (flow.screen === "hosts" && sync.moveCode) startMovePoll();
    if (flow.screen === "freshSignIn") startFreshPoll();
    if (flow.screen === "devask" && flow.blockWaiting && flow.selected?.ids?.length) {
      startBlockPoll({
        displayName: deviceDisplayName(flow.selected),
        isHost: !!flow.selected.isHost,
        ids: flow.selected.ids,
      }, true);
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
    stopMovePoll();
    stopFreshPoll();
    stopBlockPoll();
    sync.hideMoveCode();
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

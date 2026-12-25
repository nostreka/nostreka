// SPDX-License-Identifier: MPL-2.0
import { button, date, dialog, el, icon, locale, t } from "./ui.js";
import { addonText } from "./computer-settings.js";
import { webPanel } from "./web-panel.js";

const validId = id => typeof id === "string" && /^[\w-]{43}$/.test(id);
const loadFreshMs = 30_000;

function relDay(ts) {
  if (!ts) return t("never", "nigdy");
  const diff = Date.now() - ts;
  if (diff < 60_000) return t("just now", "przed chwilą");
  if (diff < 3_600_000) return t(`${Math.floor(diff / 60_000)}m ago`, `${Math.floor(diff / 60_000)} min temu`);
  if (diff < 86_400_000) return t("today", "dzisiaj");
  if (diff < 2 * 86_400_000) return t("yesterday", "wczoraj");
  return date(new Date(ts));
}

function formatGiB(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const gib = bytes / (1024 ** 3);
  return gib >= 10 ? gib.toFixed(0) : gib.toFixed(1);
}

function showModal(parent, signal, build) {
  signal.throwIfAborted();
  const box = el("dialog", "fleet-modal");
  const attempt = new AbortController();
  const stop = AbortSignal.any([signal, attempt.signal]);
  const done = Promise.withResolvers();
  let settled = false;
  function finish(ok, value) {
    if (settled) return;
    settled = true;
    attempt.abort();
    if (box.open) box.close();
    box.remove();
    if (ok) done.resolve(value);
    else done.reject(value);
  }
  signal.addEventListener("abort", () => finish(false, signal.reason), { once: true });
  box.addEventListener("cancel", event => { event.preventDefault(); finish(false, new DOMException("Cancelled", "AbortError")); });
  box.addEventListener("close", () => finish(false, new DOMException("Cancelled", "AbortError")), { once: true });
  build({ box, stop, resolve: v => finish(true, v), reject: e => finish(false, e) });
  parent.append(box);
  box.showModal();
  return done.promise;
}

function confirmModal(parent, signal, { title, body, confirmLabel, cancelLabel = t("Cancel", "Anuluj"), danger = false }) {
  return showModal(parent, signal, ({ box, resolve }) => {
    const cancel = button(cancelLabel, () => resolve(false), "secondary");
    const ok = button(confirmLabel, () => resolve(true), danger ? "danger" : "primary");
    box.append(el("div", "stack",
      el("h3", "", title),
      ...(Array.isArray(body) ? body : [el("p", "", body)]),
      el("div", "row end", cancel, ok)));
    cancel.focus();
  }).catch(() => false);
}

function passphraseModal(fleet, parent, signal, { title, target, description }) {
  return showModal(parent, signal, ({ box, stop, resolve }) => {
    const input = Object.assign(el("input"), {
      type: "password", required: true, autocomplete: "off",
      placeholder: t("Fleet passphrase", "Fraza Floty"),
      ariaLabel: t("Fleet passphrase", "Fraza Floty"),
    });
    const error = el("p", "warning");
    error.role = "alert";
    const submit = el("button", "primary", t("Confirm", "Potwierdź"));
    const cancel = button(t("Cancel", "Anuluj"), () => resolve(null), "secondary");
    const form = el("form", "stack",
      el("h3", "", title),
      target && el("p", "fleet-target", target),
      el("p", "", description),
      el("label", "", t("Fleet passphrase", "Fraza Floty"), input),
      error,
      el("div", "row end", cancel, submit));
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      input.disabled = true;
      error.textContent = "";
      try {
        const res = await fleet.unlock(input.value, stop);
        input.value = "";
        resolve(res);
      } catch (e) {
        if (stop.aborted) return;
        error.textContent = e.status === 403
          ? t("Passphrase doesn’t match. Try again.", "Fraza nie pasuje. Spróbuj ponownie.")
          : t("Couldn’t check the passphrase. Check your connection and try again.",
            "Nie udało się sprawdzić frazy. Sprawdź połączenie i spróbuj ponownie.");
        submit.disabled = false;
        input.disabled = false;
        input.select();
      }
    };
    box.append(form);
    queueMicrotask(() => input.focus());
  }).catch(() => null);
}

function deviceTypeLabel(d) {
  if (d.operator && d.services?.includes("browser")) return t("Remote browser", "Zdalna przeglądarka");
  if (d.operator) return t("Host", "Komputer");
  if (d.session) return d.kind === "mobile" ? t("Mobile app", "Aplikacja mobilna") : t("Web browser", "Przeglądarka web");
  return t("Nostreka browser", "Przeglądarka Nostreka");
}

function groupComputers(devices, hosts, devicesMeta, knownNames) {
  const hostMap = new Map((hosts ?? []).map(h => [h.id, h]));
  const groups = new Map();
  const sessions = [];
  for (const d of devices) {
    if (d.session) {
      sessions.push(d);
      continue;
    }
    const key = devicesMeta?.[d.id]?.computer || d.id;
    let group = groups.get(key);
    if (!group) {
      group = { key, devices: [], hosts: [], browsers: [], hasSidebar: false };
      groups.set(key, group);
    }
    group.devices.push(d);
    if (d.operator) group.hosts.push(d);
    else group.browsers.push(d);
    if (d.sidebar) group.hasSidebar = true;
  }
  const list = [...groups.values()].map(g => {
    const primary = g.hosts[0] ?? g.devices[0];
    const meta = devicesMeta?.[primary.id] ?? g.devices.map(d => devicesMeta?.[d.id]).find(Boolean);
    const pin = g.hosts.map(d => hostMap.get(d.id)).find(Boolean);
    const known = g.devices.map(d => knownNames.get(d.id)).find(Boolean);
    const name = meta?.name ?? pin?.name ?? known ?? primary.id;
    const isUnknown = !meta?.name && !pin?.name && !known;
    const services = new Set(g.hosts.flatMap(d => hostMap.get(d.id)?.services ?? d.services ?? []));
    const pins = g.hosts.map(d => hostMap.get(d.id)).filter(Boolean);
    const online = g.hosts.some(d => d.online);
    const blocked = g.devices.every(d => d.blocked);
    const someBlocked = g.devices.some(d => d.blocked);
    const browserOnly = g.hosts.length === 0;
    const household = g.devices.some(d => devicesMeta?.[d.id]?.household);
    return { ...g, primary, name, isUnknown, services, pins, online, blocked, someBlocked, browserOnly, household };
  });
  const counts = new Map();
  for (const c of list) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
  for (const c of list) c.duplicateName = (counts.get(c.name) ?? 0) > 1;
  list.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, locale));
  return { computers: list, sessions };
}

function roleSummary(c, hosts) {
  const items = [];
  const hostMap = new Map((hosts ?? []).map(h => [h.id, h]));
  if (c.browsers.length) items.push(t("Nostreka browser", "Przeglądarka Nostreka"));
  if (c.services.has("host")) items.push(t("Runs agents", "Uruchamia agentów"));
  const isHome = c.hosts.some(d => hostMap.get(d.id)?.roles?.home === true);
  if (isHome) items.push(t("Tet home", "Dom Teta"));
  if (c.services.has("tools") && !c.services.has("host")) items.push(t("Tools for Tet", "Narzędzia dla Teta"));
  if (c.services.has("browser")) items.push(t("Remote browser", "Zdalna przeglądarka"));
  if (c.services.has("storage")) items.push(t("Stores Space files", "Przechowuje pliki Spaces"));
  if (c.household) items.push(t("Shared with household", "Udostępniony domownikom"));
  if (c.duplicateName && !c.isUnknown) items.push(c.primary.id.slice(0, 12));
  return items.join(" · ");
}

function stateBadge(c) {
  if (c.blocked) return el("span", "fleet-state blocked", t("Blocked", "Zablokowany"));
  if (c.browserOnly) return null;
  return el("span", "fleet-state " + (c.online ? "online" : "offline"),
    c.online ? t("Online", "Online") : t("Offline", "Offline"));
}

function readingNode(reading, detailed = false) {
  if (!reading) return null;
  if (reading.failed) return el("span", "fleet-reading muted", t("No reading", "Brak odczytu"));
  const time = new Date(reading.at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  if (Date.now() - reading.at > loadFreshMs) {
    return el("span", "fleet-reading muted", t(`Outdated reading · ${time}`, `Nieaktualny odczyt · ${time}`));
  }
  const cpu = reading.cpuPercent == null ? "CPU —" : `CPU ${Math.round(reading.cpuPercent)}%`;
  const ramPct = reading.memoryTotalBytes ? Math.round((reading.memoryUsedBytes / reading.memoryTotalBytes) * 100) : null;
  const ram = ramPct == null ? ""
    : `RAM ${ramPct}% · ${formatGiB(reading.memoryUsedBytes)} / ${formatGiB(reading.memoryTotalBytes)} GB`;
  return el("span", "fleet-reading",
    el("span", "", cpu),
    ram && el("span", "", ram),
    detailed && el("small", "muted", t(`Sampled at ${time}`, `Odczyt o ${time}`)));
}

export function webFleet({ fleet, computers: managed, openComputerSettings, initialStep, closed }) {
  const controller = new AbortController();
  const { signal } = controller;
  const content = el("div", "stack fleet-root");
  const box = dialog(t("Fleet", "Flota"), content);
  box.className = "computer-settings fleet";

  let dirStatus = null;
  let fleetView = null;
  let rolloutStatus = null;
  let offline = false;
  let needsUnlock = false;
  let noticeText = "";
  let driftText = "";
  let contactsState = { loaded: false, loading: false, error: false, items: [] };
  let step = initialStep || "list"; // "list" | "add-choose" | "add-host" | "add-browser"
  let addWizard = null;
  const openKeys = new Set();
  const draftNames = new Map();
  const readings = new Map();
  const addons = new Map();
  const addonCalls = new Map();
  let shownComputers = [];
  let sessionsOpen = false;
  let loading = true;

  function clearReadings() {
    readings.clear();
  }

  async function runAuthorized(target, action) {
    driftText = "";
    if (!fleet.authorized()) {
      const res = await passphraseModal(fleet, box, signal, {
        title: t("Confirm the access change", "Potwierdź zmianę dostępu"),
        target,
        description: t("Enter your Fleet passphrase. We won’t ask again for the next 30 minutes.",
          "Wpisz frazę Floty. Nie zapytamy ponownie przez kolejne 30 minut."),
      });
      if (!res) return false;
      if (res.changed) {
        driftText = t("Fleet changed on another computer. Check it and try again.",
          "Flota zmieniła się na innym komputerze. Sprawdź stan i spróbuj ponownie.");
        await reload();
        return false;
      }
    }
    try {
      await action();
      await reload();
      return true;
    } catch (e) {
      if (signal.aborted) return false;
      if (e.code === "passphrase") {
        const res = await passphraseModal(fleet, box, signal, {
          title: t("Confirm the access change", "Potwierdź zmianę dostępu"),
          target,
          description: t("Enter your Fleet passphrase. We won’t ask again for the next 30 minutes.",
            "Wpisz frazę Floty. Nie zapytamy ponownie przez kolejne 30 minut."),
        });
        if (!res) return false;
        if (res.changed) {
          driftText = t("Fleet changed on another computer. Check it and try again.",
            "Flota zmieniła się na innym komputerze. Sprawdź stan i spróbuj ponownie.");
          await reload();
          return false;
        }
        await action();
        await reload();
        return true;
      }
      if (e.status === 409) {
        driftText = e.code === "tet-contacts"
          ? t("Withdraw contacts with other people’s Tets before moving Tet home.",
            "Wycofaj kontakty z Tetami innych osób przed przeniesieniem domu Teta.")
          : t("Fleet changed on another computer. Check it and try again.",
            "Flota zmieniła się na innym komputerze. Sprawdź stan i spróbuj ponownie.");
        await reload();
        return false;
      }
      if (e.status === 404) {
        noticeText = t("This computer is no longer in Fleet.", "Tego komputera nie ma już we Flocie.");
        await reload();
        return false;
      }
      noticeText = e.message || t("Couldn’t confirm the change. Checking…", "Nie udało się potwierdzić zmiany. Sprawdzam…");
      await reload();
      return false;
    }
  }

  // A route serves one management channel at a time, so calls to the same computer wait for each other.
  function addonCall(id, method, input) {
    const call = (addonCalls.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      signal.throwIfAborted();
      const route = managed.list().find(h => h.id === id)?.route;
      if (!route || route.offline) throw new Error("Management unavailable.");
      const panel = webPanel(managed, null, route.id, () => {}, () => {});
      signal.addEventListener("abort", panel.close, { once: true });
      try { return await panel.request(method, input); }
      finally { signal.removeEventListener("abort", panel.close); panel.close(); }
    });
    addonCalls.set(id, call);
    return call;
  }

  function showAddons(id, rows) {
    if (signal.aborted) return;
    const changed = JSON.stringify(rows) !== JSON.stringify(addons.get(id) ?? []);
    addons.set(id, rows);
    if (changed && step === "list") render();
    if (rows.some(a => a.state === "starting")) setTimeout(() => {
      const computer = shownComputers.find(c => c.hosts.some(d => d.id === id));
      if (computer) readAddons(computer);
    }, 3000);
  }

  // An older host refuses `addons.list` and shows nothing.
  function readAddons(c) {
    if (signal.aborted || !openKeys.has(c.key) || document.hidden || needsUnlock || !fleet.canManage()) return;
    for (const d of c.hosts.filter(d => d.online && !d.blocked && d.services?.some(s => s === "host" || s === "tet"))) {
      void addonCall(d.id, "addons.list", {}).catch(() => []).then(rows => showAddons(d.id, rows));
    }
  }

  async function switchAddon(id, name, enabled) {
    noticeText = "";
    try {
      showAddons(id, await addonCall(id, "addons.set", { name, enabled }));
    } catch {
      noticeText = t(`Couldn’t confirm the change to ${name}. Check the connection and try again.`,
        `Nie udało się potwierdzić zmiany dodatku ${name}. Sprawdź połączenie i spróbuj ponownie.`);
    }
    if (!signal.aborted && step === "list") render();
  }

  async function refreshReadings() {
    if (!fleet.canManage() || !dirStatus || document.hidden) return;
    const hostIds = [...new Set(dirStatus.devices.filter(d => d.operator && d.online && !d.blocked &&
      d.services?.some(s => ["host", "tet", "storage"].includes(s))).map(d => d.id))];
    await Promise.all(hostIds.map(async id => {
      const value = await fleet.hostLoad(id, signal).catch(() => null);
      if (signal.aborted || !fleet.canManage() || document.hidden) return;
      readings.set(id, value ? { ...value, at: Date.now() } : { failed: true, at: Date.now() });
    }));
    if (!signal.aborted && step === "list") render();
  }

  async function reload() {
    loading = true;
    try {
      dirStatus = await fleet.status(signal);
      offline = false;
      needsUnlock = false;
      if (fleet.canManage()) {
        try {
          fleetView = await fleet.refresh();
          rolloutStatus = await fleet.fleetStatus().catch(() => null);
        } catch (e) {
          if (signal.aborted) return;
          if (e.status === 403) {
            needsUnlock = true;
            rolloutStatus = null;
          } else {
            throw e;
          }
        }
      } else {
        fleetView = null;
        rolloutStatus = null;
      }
    } catch (e) {
      if (signal.aborted) return;
      offline = true;
    } finally {
      loading = false;
    }
    if (!signal.aborted) {
      render();
      if (!offline && fleet.canManage() && !needsUnlock) {
        void refreshReadings();
        shownComputers.forEach(readAddons);
      }
    }
  }

  async function unlockNow() {
    const res = await passphraseModal(fleet, box, signal, {
      title: t("Unlock Fleet", "Odblokuj Flotę"),
      description: t("See your computers and sessions, and reach newly added computers. You can change access for 30 minutes.",
        "Zobacz swoje komputery i sesje oraz uzyskaj dostęp do nowo dodanych komputerów. Przez 30 minut możesz zmieniać uprawnienia."),
    });
    if (!res) return;
    if (res.added?.length) {
      noticeText = t(`Added access to ${res.added.join(", ")}.`, `Dodano dostęp do: ${res.added.join(", ")}.`);
    }
    await reload();
  }

  async function blockDevices(label, deviceList) {
    const active = deviceList.filter(d => !d.blocked).slice(0, 32);
    if (!active.length) return;
    const isIssuer = active.some(d => d.manager);
    const managers = (dirStatus?.devices ?? []).filter(d => d.manager && !d.blocked);
    const isLastManager = managers.length > 0 && managers.every(m => active.some(d => d.id === m.id));
    const lines = [
      el("ul", "fleet-id-list", ...active.map(d =>
        el("li", "", el("strong", "", deviceTypeLabel(d)), " ", el("code", "", d.id)))),
      el("p", "", t("Offline hosts learn about the block when they reconnect. It doesn’t delete downloaded files or end connections set up without Connect.",
        "Komputery offline dowiedzą się o blokadzie po połączeniu. To nie usuwa pobranych plików ani połączeń skonfigurowanych bez Connect.")),
      el("p", "", t("You can’t undo a block. Next, confirm these IDs in your account.",
        "Blokady nie można cofnąć. W kolejnym kroku potwierdź te identyfikatory na swoim koncie.")),
    ];
    if (isIssuer || isLastManager) {
      lines.push(el("p", "warning", isLastManager
        ? t("This is the last Fleet manager. Blocking it stops new access changes until you set up Fleet again.",
          "To ostatni zarządca Floty. Zablokowanie go uniemożliwi zmiany dostępu do czasu ponownej konfiguracji Floty.")
        : t("This computer set up Fleet.", "Ten komputer skonfigurował Flotę.")));
    }
    const ok = await confirmModal(box, signal, {
      title: t(`Block ${label}?`, `Zablokować ${label}?`),
      body: lines,
      confirmLabel: t("Continue to block", "Przejdź do blokady"),
      danger: true,
    });
    if (!ok) return;
    const url = fleet.origin + "/login#block=" + active.map(d => d.id).join(".");
    window.open(url, "_blank", "noopener,noreferrer");
  }

  async function openTetHomeDialog(currentHomeId, tetHosts) {
    const selectedId = await showModal(box, signal, ({ box: m, resolve }) => {
      let picked = currentHomeId;
      const list = el("div", "stack");
      for (const h of tetHosts) {
        const dev = dirStatus?.devices?.find(d => d.id === h.id);
        const isOnline = dev?.online !== false;
        const radio = Object.assign(el("input"), {
          type: "radio", name: "tet-home", value: h.id, checked: h.id === currentHomeId, disabled: !isOnline,
        });
        radio.onchange = () => { picked = h.id; save.disabled = picked === currentHomeId; };
        list.append(el("label", "row", radio,
          el("span", "grow", h.name),
          el("span", "muted", isOnline ? t("Online", "Online") : t("Offline", "Offline"))));
      }
      const cancel = button(t("Cancel", "Anuluj"), () => resolve(null), "secondary");
      const save = button(t("Continue", "Dalej"), () => resolve(picked), "primary");
      save.disabled = true;
      m.append(el("div", "stack",
        el("h3", "", t("Change Tet home", "Zmień dom Teta")),
        list,
        el("div", "row end", cancel, save)));
    }).catch(() => null);
    if (!selectedId || selectedId === currentHomeId) return;
    const nextName = tetHosts.find(h => h.id === selectedId)?.name ?? selectedId;
    const oldName = currentHomeId && (tetHosts.find(h => h.id === currentHomeId)?.name ?? currentHomeId);
    const ok = await confirmModal(box, signal, oldName ? {
      title: t(`Move Tet home to ${nextName}?`, `Przenieść dom Teta na ${nextName}?`),
      body: t(`New conversations with Tet will use ${nextName}. Conversations, memory and reminders on ${oldName} stay there and aren’t copied.`,
        `Nowe rozmowy z Tetem będą działać na ${nextName}. Rozmowy, pamięć i przypomnienia na ${oldName} tam zostaną i nie są kopiowane.`),
      confirmLabel: t("Change Tet home", "Zmień dom Teta"),
    } : {
      title: t(`Use ${nextName} as Tet home?`, `Użyć ${nextName} jako domu Teta?`),
      body: t(`New conversations with Tet will use ${nextName}.`, `Nowe rozmowy z Tetem będą działać na ${nextName}.`),
      confirmLabel: t("Use as Tet home", "Użyj jako domu Teta"),
    });
    if (!ok) return;
    await runAuthorized(`${nextName} · ${t("Tet home", "Dom Teta")}`, () => fleet.saveRoles({ home: selectedId }, signal));
  }

  function renderAddWizard() {
    content.replaceChildren();
    const back = button(t("← Back", "← Wstecz"), () => { step = "list"; addWizard = null; render(); }, "plain");
    if (step === "add-choose") {
      const heading = el("h3", "", t("Add computer", "Dodaj komputer"));
      heading.tabIndex = -1;
      content.append(
        el("div", "row", back),
        heading,
        el("div", "stack",
          button(el("span", "stack", el("strong", "", t("Computer", "Komputer")),
            el("small", "muted", t("Run agents, Tet or Space files", "Uruchamiaj agentów, Teta lub pliki Spaces"))),
          () => { step = "add-host"; addWizard = { kind: "host", stage: 1, id: "", name: "", error: "" }; render(); }, "secondary"),
          button(el("span", "stack", el("strong", "", t("Remote browser", "Zdalna przeglądarka")),
            el("small", "muted", t("Requires Linux x86-64", "Wymaga Linuksa x86-64"))),
          () => { step = "add-browser"; addWizard = { kind: "browser", stage: 1, id: "", name: "", error: "" }; render(); }, "secondary")));
      heading.focus();
      return;
    }

    const isBrowser = addWizard?.kind === "browser" || step === "add-browser";
    if (!addWizard) addWizard = { kind: isBrowser ? "browser" : "host", stage: 1, id: "", name: "", error: "" };

    if (addWizard.stage === 1) {
      const heading = el("h3", "", t("1 of 3 · Get the Host ID", "1 z 3 · Pobierz ID hosta"));
      heading.tabIndex = -1;
      const cmd = isBrowser
        ? "curl -fsSL https://nos.re/install-browser.sh | sh"
        : "curl -fsSL https://nos.re/install.sh | sh";
      const idInput = Object.assign(el("input"), {
        value: addWizard.id, placeholder: t("43-character Host ID", "43-znakowe ID hosta"), autocomplete: "off",
      });
      idInput.oninput = () => { addWizard.id = idInput.value.trim(); };
      const err = el("p", "warning", addWizard.error);
      err.role = "alert";
      const checkBtn = button(t("Check computer", "Sprawdź komputer"), async () => {
        const id = idInput.value.trim();
        addWizard.id = id;
        if (!validId(id)) {
          addWizard.error = t("Paste the full 43-character Host ID from the terminal.",
            "Wklej pełne 43-znakowe ID hosta z terminala.");
          render();
          return;
        }
        addWizard.error = "";
        if ((fleetView?.hosts ?? []).some(h => h.id === id)) {
          addWizard.error = t("This computer is already in Fleet.", "Ten komputer jest już we Flocie.");
          render();
          return;
        }
        await runAuthorized(t("Check computer", "Sprawdź komputer"), async () => {
          if ((fleetView?.hosts ?? []).some(h => h.id === id)) {
            addWizard.error = t("This computer is already in Fleet.", "Ten komputer jest już we Flocie.");
            return;
          }
          const info = await fleet.inspectHost(id);
          if (!info) {
            addWizard.error = t("No matching request. Check the full Host ID and sign-in on the other computer.",
              "Brak pasującej prośby. Sprawdź pełne ID hosta i logowanie na drugim komputerze.");
            return;
          }
          addWizard.inspected = info;
          addWizard.name = addWizard.name || info.name || "";
          addWizard.agents = info.services?.includes("tools") ?? false;
          addWizard.peer = info.services?.includes("host") ?? false;
          addWizard.stage = 2;
        });
        render();
      }, "primary");
      const opts = el("details", "",
        el("summary", "", t("Options and existing installations", "Opcje i istniejące instalacje")),
        el("p", "muted", t("If Nostreka AI is already installed, run `nostreka-ai pair` in its terminal to get a new Host ID.",
          "Jeśli Nostreka AI jest już zainstalowane, uruchom `nostreka-ai pair` w terminalu, żeby uzyskać nowe ID hosta.")));
      content.append(
        el("div", "row", back),
        heading,
        noticeText && el("p", "fleet-notice", noticeText),
        driftText && el("p", "warning", driftText),
        el("pre", "fleet-code", cmd),
        el("div", "actions", button(t("Copy command", "Kopiuj polecenie"), () => navigator.clipboard.writeText(cmd), "secondary")),
        opts,
        el("label", "", t("Host ID", "ID hosta"), idInput),
        err,
        el("div", "row end", checkBtn));
      heading.focus();
      return;
    }

    if (addWizard.stage === 2) {
      const heading = el("h3", "", t("2 of 3 · Check computer", "2 z 3 · Sprawdź komputer"));
      heading.tabIndex = -1;
      const info = addWizard.inspected;
      const nameInput = Object.assign(el("input"), {
        value: addWizard.name, maxLength: 60, required: true,
        placeholder: t("Private name", "Prywatna nazwa"),
      });
      nameInput.oninput = () => { addWizard.name = nameInput.value; };
      const err = el("p", "warning", addWizard.error);
      err.role = "alert";
      const switches = [];
      if (info.services?.includes("tools")) {
        const sw = Object.assign(el("input"), { type: "checkbox", role: "switch", checked: addWizard.agents });
        sw.onchange = () => { addWizard.agents = sw.checked; };
        switches.push(el("label", "row", el("span", "grow", t("Tet may run agents here", "Tet może uruchamiać tu agentów")), sw));
      }
      if (info.services?.includes("host") && dirStatus?.peer === 1) {
        const sw = Object.assign(el("input"), { type: "checkbox", role: "switch", checked: addWizard.peer });
        sw.onchange = () => { addWizard.peer = sw.checked; };
        switches.push(el("label", "row", el("span", "grow", t("Link to my other computers", "Połącz z moimi innymi komputerami")), sw));
      }
      const addBtn = button(t("Add computer", "Dodaj komputer"), async () => {
        const name = nameInput.value.trim();
        if (!name) {
          addWizard.error = t("Enter a private name.", "Wpisz prywatną nazwę.");
          render();
          return;
        }
        addWizard.error = "";
        const ok = await runAuthorized(`${name} · ${t("Add computer", "Dodaj komputer")}`, async () => {
          await fleet.addHost({
            id: info.id, name, services: info.services,
            agents: !!addWizard.agents,
            ...(dirStatus?.peer === 1 && info.services.includes("host") && { peer: !!addWizard.peer }),
          }, signal);
        });
        if (ok) {
          addWizard.stage = 3;
          render();
        }
      }, "primary");
      content.append(
        el("div", "row", back),
        heading,
        noticeText && el("p", "fleet-notice", noticeText),
        driftText && el("p", "warning", driftText),
        el("p", "", t("Host ID:", "ID hosta:"), " ", el("code", "", info.id)),
        el("p", "muted", t("Services: ", "Usługi: ") + (info.services ?? []).join(", ")),
        el("label", "", t("Private name", "Prywatna nazwa"), nameInput),
        ...switches,
        el("p", "muted", t("Your other computers get access right away. On other web and phone sessions, unlock Fleet to reach it.",
          "Twoje pozostałe komputery dostaną dostęp od razu. Na innych sesjach webowych i telefonach odblokuj Flotę, żeby z niego korzystać.")),
        err,
        el("div", "row end", addBtn));
      heading.focus();
      return;
    }

    // Stage 3: Confirm on the other computer
    const heading = el("h3", "", t("3 of 3 · Confirm on the other computer", "3 z 3 · Potwierdź na drugim komputerze"));
    heading.tabIndex = -1;
    const ownerId = dirStatus?.devices?.find(d => d.manager)?.id ?? fleet.selfId() ?? "";
    const matched = dirStatus?.devices?.find(d => d.id === addWizard.inspected?.id);
    const connected = matched && !matched.pending && matched.online;
    content.append(
      heading,
      el("p", "", t("Paste this Owner ID into the terminal and confirm there. Keep your passphrase here.",
        "Wklej to ID właściciela w terminalu i potwierdź na drugim komputerze. Frazę zostaw tutaj.")),
      el("pre", "fleet-code", ownerId),
      el("div", "actions", button(t("Copy Owner ID", "Kopiuj ID właściciela"), () => navigator.clipboard.writeText(ownerId), "secondary")),
      el("p", connected ? "fleet-state online" : "muted",
        connected ? t("Connected", "Połączono") : t("Waiting for the computer…", "Czekam na komputer…")),
      el("div", "row end",
        button(t("Refresh", "Odśwież"), () => reload(), "secondary"),
        button(t("Done", "Gotowe"), () => { step = "list"; addWizard = null; reload(); }, "primary")));
    heading.focus();
  }

  function render() {
    if (step !== "list") return renderAddWizard();
    const activeEl = document.activeElement;
    const focusKey = activeEl?.dataset?.focusKey;
    content.replaceChildren();

    const unlocked = fleet.canManage() && !needsUnlock;
    const supported = fleet.supported();
    const selfId = fleet.selfId();
    const hosts = fleetView?.hosts ?? [];
    const devicesMeta = fleetView?.devices ?? {};
    const unlistedHosts = fleetView?.unlistedHosts ?? [];
    const roles = fleetView?.roles ?? {};
    const dirDevices = dirStatus?.devices ?? [];
    const knownNames = fleet.knownNames();
    const { computers, sessions } = groupComputers(dirDevices, hosts, devicesMeta, knownNames);
    shownComputers = computers;
    const tetHosts = hosts.filter(h => h.services.includes("tet"));
    const currentHome = tetHosts.find(h => h.roles?.home === true);
    const hasRemoteBrowser = hosts.some(h => h.services.includes("browser"));
    const primaryBrowser = hosts.find(h => h.services.includes("browser") && h.placement === "open");
    const lockedByReview = !!roles.proposal;

    // Notices
    if (offline) {
      content.append(el("p", "warning", t("You’re offline. Edits are disabled; you can still lock this browser.",
        "Jesteś offline. Zmiany są wyłączone; nadal możesz zablokować przeglądarkę.")));
    }
    if (!offline && dirStatus && !supported) {
      content.append(el("p", "warning", t("Update Connect to manage Fleet here.",
        "Zaktualizuj Connect, żeby zarządzać Flotą tutaj.")));
    }
    if (noticeText) content.append(el("p", "fleet-notice", noticeText));
    if (driftText) content.append(el("p", "warning", driftText));

    // Locked state banner + new computer check
    if (!unlocked && supported && !offline) {
      const unknownApprovedHost = dirDevices.some(d => d.operator && !d.pending && !d.blocked &&
        !d.services?.includes("browser") && !knownNames.has(d.id));
      content.append(el("div", "fleet-banner row wrap",
        el("span", "grow", unknownApprovedHost
          ? t("A new computer is available. Unlock Fleet to use it here.",
            "Dostępny jest nowy komputer. Odblokuj Flotę, żeby z niego korzystać.")
          : t("Unlock Fleet to manage computers, roles and sessions.",
            "Odblokuj Flotę, żeby zarządzać komputerami, rolami i sesjami.")),
        button(t("Unlock Fleet", "Odblokuj Flotę"), unlockNow, "primary")));
    }

    // Legacy role review
    if (unlocked && roles.proposal && !offline) {
      let chosenHome = roles.proposal.home;
      const chosenAgents = new Set(roles.proposal.agents ?? []);
      const reviewBox = el("section", "fleet-banner stack",
        el("h3", "", t("Confirm computer roles", "Potwierdź role komputerów")),
        el("p", "muted", t("Choose which computer is your Tet home and where Tet may run agents.",
          "Wybierz komputer będący domem Teta i komputery, na których Tet może uruchamiać agentów.")));
      if (tetHosts.length) {
        for (const h of tetHosts) {
          const r = Object.assign(el("input"), { type: "radio", name: "review-home", checked: h.id === chosenHome });
          r.onchange = () => { chosenHome = h.id; };
          reviewBox.append(el("label", "row", r, el("span", "", h.name + " · " + t("Tet home", "Dom Teta"))));
        }
      }
      for (const h of hosts.filter(h => h.services.includes("tools"))) {
        const cb = Object.assign(el("input"), { type: "checkbox", checked: chosenAgents.has(h.id) });
        cb.onchange = () => { cb.checked ? chosenAgents.add(h.id) : chosenAgents.delete(h.id); };
        reviewBox.append(el("label", "row", cb, el("span", "", h.name + " · " + t("Tet may run agents here", "Tet może uruchamiać tu agentów"))));
      }
      reviewBox.append(el("div", "row end", button(t("Save roles", "Zapisz role"), () =>
        runAuthorized(t("Confirm computer roles", "Potwierdź role komputerów"), () =>
          fleet.saveRoles({ home: chosenHome, agents: [...chosenAgents], reviewed: hosts.map(h => h.id) }, signal)), "primary")));
      content.append(reviewBox);
    }

    // Peer link review
    if (unlocked && roles.reviewPeers?.length && !roles.proposal && !offline) {
      const reviewNames = roles.reviewPeers.map(id => hosts.find(h => h.id === id)?.name ?? id.slice(0, 12)).join(", ");
      content.append(el("section", "fleet-banner stack",
        el("h3", "", t("Link your computers?", "Połączyć Twoje komputery?")),
        el("p", "muted", t(`Agents on linked computers can start work and read threads on each other (${reviewNames}).`,
          `Agenci na połączonych komputerach mogą uruchamiać zadania i czytać wątki między sobą (${reviewNames}).`)),
        el("div", "actions",
          button(t("Link computers", "Połącz komputery"), () =>
            runAuthorized(t("Link computers", "Połącz komputery"), () =>
              fleet.saveRoles({ reviewPeers: roles.reviewPeers, enabled: true }, signal)), "primary"),
          button(t("Keep separate", "Zostaw osobno"), () =>
            runAuthorized(t("Keep computers separate", "Zostaw komputery osobno"), () =>
              fleet.saveRoles({ reviewPeers: roles.reviewPeers, enabled: false }, signal)), "secondary"))));
    }

    if (unlocked && roles.error && !offline) {
      content.append(el("div", "fleet-banner row wrap",
        el("span", "grow warning", t("Some Fleet routes couldn’t be updated.", "Nie udało się zaktualizować części tras Floty.")),
        button(t("Try again", "Spróbuj ponownie"), () =>
          runAuthorized(t("Retry Fleet sync", "Ponów synchronizację Floty"), () => fleet.reconcileRoles(signal)), "secondary")));
    }

    // Computers section
    const compHeader = el("div", "row wrap fleet-section-head",
      el("h3", "grow", t("Computers", "Komputery")),
      unlocked && supported && !offline && !lockedByReview &&
        button(t("Add computer", "Dodaj komputer"), () => { step = "add-choose"; render(); }, "primary"),
      button(t("Refresh", "Odśwież"), () => reload(), "secondary"));
    content.append(compHeader);

    if (loading && !dirStatus) {
      content.append(el("p", "muted", t("Loading Fleet…", "Wczytuję Flotę…")));
    } else if (!computers.length) {
      content.append(el("p", "muted", t("No computers in Fleet.", "Brak komputerów we Flocie.")));
    } else {
      const compList = el("div", "stack fleet-list");
      for (const c of computers) {
        const det = el("details", "fleet-row");
        det.open = openKeys.has(c.key);
        det.ontoggle = () => {
          if (!det.open) openKeys.delete(c.key);
          else if (!openKeys.has(c.key)) {
            openKeys.add(c.key);
            readAddons(c);
          }
        };
        const reading = unlocked && c.online ? c.hosts.map(d => readings.get(d.id)).find(Boolean) : null;
        const roleLine = unlocked ? roleSummary(c, hosts) : "";
        const sum = el("summary", "fleet-summary",
          el("div", "fleet-summary-main",
            el("strong", "truncate", c.name),
            roleLine && el("small", "muted", roleLine)),
          el("div", "fleet-summary-meta",
            stateBadge(c),
            readingNode(reading)));
        det.append(sum);

        const body = el("div", "fleet-body stack");
        if (reading) body.append(readingNode(reading, true));
        if (c.someBlocked) {
          const waiting = dirDevices.filter(d => d.operator && !d.blocked && !d.online).map(d => d.name);
          body.append(el("p", "warning", waiting.length
            ? t(`Blocked in Connect. Waiting for confirmation from: ${waiting.join(", ")}.`,
              `Zablokowano w Connect. Czekam na potwierdzenie od: ${waiting.join(", ")}.`)
            : t("Blocked in Connect.", "Zablokowano w Connect.")));
        }

        if (unlocked && !lockedByReview && !offline) {
          // 1. Rename
          const nameKey = "name:" + c.key;
          const nameInput = Object.assign(el("input"), {
            value: draftNames.get(c.key) ?? c.name, maxLength: 60,
            ariaLabel: t("Computer name", "Nazwa komputera"),
          });
          nameInput.dataset.focusKey = nameKey;
          nameInput.oninput = () => draftNames.set(c.key, nameInput.value);
          const saveName = button(t("Save", "Zapisz"), async () => {
            const next = nameInput.value.trim();
            if (!next || next === c.name) return;
            const ok = await runAuthorized(`${c.name} · ${t("Rename", "Zmień nazwę")} → ${next}`, async () => {
              for (const d of c.devices) {
                const kind = devicesMeta[d.id]?.kind ?? (d.operator ? (d.services?.includes("browser") ? "remote-browser" : "host") : "browser");
                await fleet.setDevice(d.id, { ...(devicesMeta[d.id] ?? {}), kind, name: next });
              }
            });
            if (ok) draftNames.delete(c.key);
          }, "secondary");
          body.append(el("div", "row", nameInput, saveName));

          // 2. Role switches
          for (const pin of c.pins) {
            if (pin.services.includes("tools")) {
              const sw = Object.assign(el("input"), { type: "checkbox", role: "switch", checked: pin.roles?.agents === true });
              sw.onchange = async () => {
                const next = sw.checked;
                sw.checked = !next;
                sw.disabled = true;
                await runAuthorized(`${c.name} · ${t("Tet may run agents here", "Tet może uruchamiać tu agentów")} → ${next ? t("On", "Wł.") : t("Off", "Wył.")}`,
                  () => fleet.saveRoles({ host: pin.id, enabled: next }, signal));
                sw.disabled = false;
              };
              body.append(el("label", "row", el("span", "grow", t("Tet may run agents here", "Tet może uruchamiać tu agentów")), sw));
            }

            if (pin.services.includes("host") && dirStatus?.peer === 1) {
              const sw = Object.assign(el("input"), { type: "checkbox", role: "switch", checked: pin.roles?.peer === true });
              sw.onchange = async () => {
                const next = sw.checked;
                sw.checked = !next;
                sw.disabled = true;
                await runAuthorized(`${c.name} · ${t("Link to my other computers", "Połącz z innymi komputerami")} → ${next ? t("On", "Wł.") : t("Off", "Wył.")}`,
                  () => fleet.saveRoles({ peer: pin.id, enabled: next }, signal));
                sw.disabled = false;
              };
              body.append(el("label", "row", el("span", "grow", t("Link to my other computers", "Połącz z moimi innymi komputerami"),
                el("small", "muted", t("Agents on linked computers can start work and read threads on each other.",
                  "Agenci na połączonych komputerach mogą uruchamiać zadania i czytać wątki między sobą."))), sw));
            }

            if (pin.services.includes("host") && hasRemoteBrowser) {
              const sw = Object.assign(el("input"), { type: "checkbox", role: "switch", checked: devicesMeta[pin.id]?.browserAccess !== false });
              sw.onchange = async () => {
                const next = sw.checked;
                sw.checked = !next;
                sw.disabled = true;
                await runAuthorized(`${c.name} · ${t("Agents can use the remote browser", "Agenci mogą używać zdalnej przeglądarki")} → ${next ? t("On", "Wł.") : t("Off", "Wył.")}`,
                  () => fleet.saveBrowserAccess({ peer: pin.id, enabled: next }, signal));
                sw.disabled = false;
              };
              body.append(el("label", "row", el("span", "grow", t("Agents can use the remote browser", "Agenci mogą używać zdalnej przeglądarki")), sw));
            }

            if (pin.services.includes("browser")) {
              const isPrimary = primaryBrowser?.id === pin.id;
              body.append(el("div", "row",
                el("span", "grow",
                  isPrimary ? t("Default for new tabs", "Domyślna dla nowych kart") : t("Remote browser", "Zdalna przeglądarka"),
                  el("small", "muted", t("Open tabs stay where they are.", "Otwarte karty zostają tam, gdzie są."))),
                isPrimary
                  ? el("span", "badge", t("Default", "Domyślna"))
                  : button(t("Use for new tabs", "Używaj dla nowych kart"), () =>
                      runAuthorized(`${c.name} · ${t("Use for new tabs", "Używaj dla nowych kart")}`,
                        () => fleet.saveBrowserAccess({ primary: pin.id }, signal)), "secondary")));
            }

            if (pin.services.includes("tet")) {
              if (tetHosts.length <= 1 && currentHome) {
                body.append(el("p", "muted", t("Tet home", "Dom Teta")));
              } else if (tetHosts.length <= 1) {
                body.append(el("div", "row",
                  el("span", "grow", t("Tet home: none selected", "Dom Teta: nie wybrano")),
                  button(t("Use as Tet home", "Użyj jako domu Teta"), () => openTetHomeDialog(null, tetHosts), "secondary")));
              } else {
                body.append(el("div", "row",
                  el("span", "grow", t("Tet home: ", "Dom Teta: ") + (currentHome?.name ?? t("None", "Brak"))),
                  button(currentHome ? t("Change…", "Zmień…") : t("Choose…", "Wybierz…"), () => openTetHomeDialog(currentHome?.id ?? null, tetHosts), "secondary")));
              }
            }
          }

          // Shared with household
          const hhSw = Object.assign(el("input"), { type: "checkbox", role: "switch", checked: c.household });
          hhSw.onchange = async () => {
            const next = hhSw.checked;
            hhSw.checked = !next;
            hhSw.disabled = true;
            await runAuthorized(`${c.name} · ${t("Shared with household", "Udostępniony domownikom")} → ${next ? t("On", "Wł.") : t("Off", "Wył.")}`, async () => {
              for (const d of c.devices) {
                const kind = devicesMeta[d.id]?.kind ?? (d.operator ? (d.services?.includes("browser") ? "remote-browser" : "host") : "browser");
                await fleet.setDevice(d.id, { ...(devicesMeta[d.id] ?? {}), kind, name: c.name, household: next });
              }
            });
            hhSw.disabled = false;
          };
          body.append(el("label", "row", el("span", "grow", t("Shared with household", "Udostępniony domownikom")), hhSw));

          // Add-ons
          for (const d of c.hosts.filter(d => d.online && addons.get(d.id)?.length)) {
            body.append(el("strong", "", t("Add-ons", "Dodatki")));
            for (const addon of addons.get(d.id)) {
              const text = addonText(addon, t);
              const sw = Object.assign(el("input"), { type: "checkbox", role: "switch", checked: addon.enabled,
                disabled: addon.state === "invalid" && !addon.enabled });
              sw.dataset.focusKey = `addon:${d.id}:${addon.name}`;
              sw.onchange = () => switchAddon(d.id, addon.name, sw.checked);
              body.append(el("label", "row", el("span", "grow", addon.name,
                el("small", ["failed", "invalid"].includes(addon.state) ? "warning" : "muted", text.state),
                el("small", "muted", text.access)), sw));
            }
          }

          // Link to Providers, usage and storage
          const manageableHost = c.hosts.find(d => d.services?.some(s => s === "host" || s === "tet"));
          if (manageableHost && openComputerSettings) {
            body.append(el("div", "actions", button(t("Providers, usage and storage", "Dostawcy, zużycie i dysk"), () => {
              box.close();
              openComputerSettings(manageableHost.id);
            }, "secondary")));
          }
        }

        // Technical details
        const tech = el("details", "fleet-tech",
          el("summary", "", t("Technical details", "Szczegóły techniczne")));
        for (const d of c.devices) {
          const dActions = el("div", "actions");
          if (d.id !== selfId && !d.blocked) {
            dActions.append(button(t("Block only this device", "Zablokuj tylko to urządzenie"), () => blockDevices(d.name || d.id.slice(0, 12), [d]), "secondary"));
          }
          if (unlocked && !lockedByReview && !offline && d.id !== selfId && !d.sidebar) {
            dActions.append(button(t("Remove device", "Usuń urządzenie"), async () => {
              const ok = await confirmModal(box, signal, {
                title: t(`Remove ${deviceTypeLabel(d)}?`, `Usunąć ${deviceTypeLabel(d)}?`),
                body: el("code", "", d.id),
                confirmLabel: t("Remove", "Usuń"),
                danger: true,
              });
              if (!ok) return;
              await runAuthorized(`${c.name} · ${t("Remove device", "Usuń urządzenie")}`, () => fleet.removeComputer(d.id, signal));
            }, "secondary"));
          }
          tech.append(el("div", "fleet-tech-item stack",
            el("p", "", el("strong", "", deviceTypeLabel(d)), " · ", el("code", "", d.id)),
            el("p", "muted", d.blocked ? t("Blocked", "Zablokowane") : d.online ? t("Online", "Online") : t("Offline", "Offline")),
            dActions));
        }
        body.append(tech);

        // Danger actions
        const dangerRow = el("div", "actions");
        if (!c.devices.every(d => d.id === selfId || d.blocked)) {
          dangerRow.append(button(t("Block lost computer", "Zablokuj zgubiony komputer"),
            () => blockDevices(c.name, c.devices.filter(d => d.id !== selfId)), "secondary"));
        }
        if (unlocked && !lockedByReview && !offline) {
          if (c.hasSidebar && c.browserOnly) {
            body.append(el("p", "muted",
              t("This browser syncs tabs. Remove it in Nostreka on a computer, or block it here if you lost it.",
                "Ta przeglądarka synchronizuje karty. Usuń ją w Nostrece na komputerze lub zablokuj ją tutaj, jeśli została zgubiona.")));
          } else if (c.hasSidebar && c.hosts.length) {
            dangerRow.append(button(t("Remove its services", "Usuń jego usługi"), async () => {
              const ok = await confirmModal(box, signal, {
                title: t(`Remove services on ${c.name}?`, `Usunąć usługi na ${c.name}?`),
                body: t("Removes now: Threads and agents, Space files. Stays: Nostreka browser. It syncs tabs, and only Nostreka on a computer can change their key. If you lost this computer, block it.",
                  "Usuwa teraz: Wątki i agentów, pliki Spaces. Zostaje: przeglądarka Nostreka. Synchronizuje ona karty, a ich klucz może zmienić tylko Nostreka na komputerze. Jeśli komputer został zgubiony, zablokuj go."),
                confirmLabel: t("Remove its services", "Usuń usługi"),
                danger: true,
              });
              if (!ok) return;
              await runAuthorized(`${c.name} · ${t("Remove its services", "Usuń usługi")}`, async () => {
                for (const h of c.hosts) await fleet.removeComputer(h.id, signal);
              });
            }, "danger"));
          } else if (!c.devices.some(d => d.id === selfId)) {
            dangerRow.append(button(t("Remove computer", "Usuń komputer"), async () => {
              const ok = await confirmModal(box, signal, {
                title: t(`Remove ${c.name}?`, `Usunąć ${c.name}?`),
                body: t(`Remove ${c.name} and all its devices, including any operators they approved? Downloaded data stays on the computer.`,
                  `Usunąć ${c.name} i wszystkie jego urządzenia, w tym zatwierdzone hosty? Pobrane dane pozostają na komputerze.`),
                confirmLabel: t("Remove computer", "Usuń komputer"),
                danger: true,
              });
              if (!ok) return;
              await runAuthorized(`${c.name} · ${t("Remove computer", "Usuń komputer")}`, async () => {
                const ordered = [...c.hosts, ...c.browsers];
                for (const d of ordered) await fleet.removeComputer(d.id, signal);
              });
            }, "danger"));
          }
        }
        if (dangerRow.childElementCount) body.append(dangerRow);
        det.append(body);
        compList.append(det);
      }
      content.append(compList);
    }

    // Sessions section
    if (sessions.length) {
      const sorted = [...sessions].sort((a, b) => Number(b.id === selfId) - Number(a.id === selfId) || (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
      const latest = Math.max(...sorted.map(s => s.lastUsed ?? 0));
      const sessionName = s => {
        if (!unlocked) return s.id === selfId ? (fleet.trusted() ? t("This browser", "Ta przeglądarka") : t("This tab", "Ta karta")) : s.id;
        return devicesMeta[s.id]?.name || (s.kind === "mobile" ? t("Mobile app", "Aplikacja mobilna") : t("Web browser", "Przeglądarka web"));
      };
      const previewNames = sorted.slice(0, 2).map(sessionName).join(", ") + (sorted.length > 2 ? ` +${sorted.length - 2}` : "");
      const sessDetails = el("details", "fleet-sessions");
      sessDetails.open = sessionsOpen;
      sessDetails.ontoggle = () => { sessionsOpen = sessDetails.open; };
      sessDetails.append(el("summary", "fleet-summary",
        el("div", "fleet-summary-main",
          el("strong", "", t(`${sorted.length} ${sorted.length === 1 ? "session" : "sessions"} · last used ${relDay(latest)}`,
            `${sorted.length} ${sorted.length === 1 ? "sesja" : "sesje"} · ostatnio ${relDay(latest)}`)),
          el("small", "muted", previewNames))));

      const sessList = el("div", "stack fleet-body");
      const nameCounts = new Map();
      for (const s of sorted) {
        const n = sessionName(s);
        nameCounts.set(n, (nameCounts.get(n) ?? 0) + 1);
      }
      for (const s of sorted) {
        const isCurrent = s.id === selfId;
        const name = sessionName(s);
        const dup = (nameCounts.get(name) ?? 0) > 1;
        const when = t(`Last used ${relDay(s.lastUsed)}`, `Ostatnio ${relDay(s.lastUsed)}`) +
          (dup && s.lastUsed ? " · " + new Date(s.lastUsed).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) : "");
        const tag = isCurrent ? el("span", "badge", fleet.trusted() ? t("This browser", "Ta przeglądarka") : t("This tab", "Ta karta")) : null;
        const actions = el("div", "actions");
        if (isCurrent) {
          actions.append(button(t("Lock", "Zablokuj"), () => { box.close(); void fleet.leave(); }, "secondary"));
        } else {
          if (unlocked && !offline && !lockedByReview) {
            if (hasRemoteBrowser && dirStatus?.browserSessions === 1) {
              const brSw = Object.assign(el("input"), { type: "checkbox", role: "switch", checked: devicesMeta[s.id]?.browserAccess === true });
              brSw.ariaLabel = t(`Remote browser · ${name}`, `Zdalna przeglądarka · ${name}`);
              brSw.onchange = async () => {
                const next = brSw.checked;
                brSw.checked = !next;
                brSw.disabled = true;
                await runAuthorized(`${name} · ${t("Remote browser", "Zdalna przeglądarka")} → ${next ? t("On", "Wł.") : t("Off", "Wył.")}`,
                  () => fleet.saveBrowserAccess({ peer: s.id, enabled: next }, signal));
                brSw.disabled = false;
              };
              actions.append(el("label", "row", el("small", "", t("Remote browser", "Zdalna przeglądarka")), brSw));
            }
            const outBtn = button(t("Log out", "Wyloguj"), () =>
              runAuthorized(`${name} · ${t("Log out", "Wyloguj")}`, () => fleet.removeComputer(s.id, signal)), "secondary");
            outBtn.ariaLabel = t(`Log out · ${name}`, `Wyloguj · ${name}`);
            actions.append(outBtn);
          } else if (!s.blocked) {
            actions.append(button(t("Block…", "Zablokuj…"), () => blockDevices(name, [s]), "secondary"));
          }
        }
        sessList.append(el("div", "row wrap fleet-session-row",
          el("div", "grow", el("div", "row", el("strong", "", name), tag), el("small", "muted", when)),
          actions));
      }
      const others = sorted.filter(s => s.id !== selfId);
      sessList.append(el("div", "row wrap fleet-sessions-footer",
        el("small", "muted grow", t("Sessions expire after 30 days of inactivity.", "Sesje wygasają po 30 dniach bezczynności.")),
        unlocked && !offline && !lockedByReview && others.length > 0 && button(t("Log out all others", "Wyloguj wszystkie inne"), async () => {
          const ok = await confirmModal(box, signal, {
            title: t("Log out all other sessions?", "Wylogować wszystkie inne sesje?"),
            body: t("Installed computers stay connected.", "Zainstalowane komputery pozostaną połączone."),
            confirmLabel: t("Log out all others", "Wyloguj wszystkie inne"),
            danger: true,
          });
          if (!ok) return;
          let failed = 0;
          await runAuthorized(t("Log out all other sessions", "Wyloguj wszystkie inne sesje"), async () => {
            for (const s of others) {
              try { await fleet.removeComputer(s.id, signal); } catch { failed++; }
            }
          });
          if (failed) {
            noticeText = t(`Couldn’t log out ${failed} ${failed === 1 ? "session" : "sessions"}. Try again.`,
              `Nie udało się wylogować ${failed} sesji. Spróbuj ponownie.`);
            render();
          }
        }, "secondary")));
      sessDetails.append(sessList);
      content.append(sessDetails);
    }

    // Missing from Connect
    if (unlocked && unlistedHosts.length) {
      content.append(el("h3", "", t("Missing from Connect", "Brak w Connect")));
      for (const h of unlistedHosts) {
        content.append(el("div", "row wrap fleet-row-plain",
          el("div", "grow",
            el("strong", "", `${h.name} · ${t("Missing from Connect", "Brak w Connect")}`),
            el("small", "muted", t("Fleet still has this computer’s saved ID. Removing it won’t affect other computers.",
              "Flota nadal ma zapisane ID tego komputera. Usunięcie nie wpłynie na pozostałe komputery."))),
          !offline && button(t("Remove", "Usuń"), async () => {
            const ok = await confirmModal(box, signal, {
              title: t(`Remove ${h.name}?`, `Usunąć ${h.name}?`),
              body: t("If this computer returns, you’ll need to pair it again.",
                "Jeśli ten komputer wróci, trzeba go będzie sparować ponownie."),
              confirmLabel: t("Remove", "Usuń"),
              danger: true,
            });
            if (!ok) return;
            await runAuthorized(`${h.name} · ${t("Remove", "Usuń")}`, () => fleet.removeDevice(h.id, signal));
          }, "secondary")));
      }
    }

    // Contacts with other people's Tets
    if (unlocked && tetHosts.length) {
      const contactsBox = el("section", "stack fleet-contacts",
        el("h3", "", t("Contacts with other people’s Tets", "Kontakty z Tetami innych osób")));
      if (!contactsState.loaded && !contactsState.loading) {
        contactsBox.append(el("div", "actions", button(t("Show contacts", "Pokaż kontakty"), async () => {
          contactsState = { loaded: false, loading: true, error: false, items: [] };
          render();
          const ok = await runAuthorized(t("Show contacts", "Pokaż kontakty"), async () => {
            const items = await fleet.personContacts();
            contactsState = { loaded: true, loading: false, error: false, items };
          });
          if (!ok && contactsState.loading) {
            contactsState = { loaded: false, loading: false, error: true, items: [] };
          }
          render();
        }, "secondary")));
      } else if (contactsState.loading) {
        contactsBox.append(el("p", "muted", t("Loading contacts…", "Wczytuję kontakty…")));
      } else if (contactsState.error) {
        contactsBox.append(el("div", "row",
          el("span", "warning grow", t("Couldn’t load contacts.", "Nie udało się wczytać kontaktów.")),
          button(t("Try again", "Spróbuj ponownie"), () => { contactsState = { loaded: false, loading: false, error: false, items: [] }; render(); }, "secondary")));
      } else if (!contactsState.items.length) {
        contactsBox.append(el("p", "muted", t("No contacts", "Brak kontaktów")));
      } else {
        for (const c of contactsState.items) {
          const name = c.name || c.id.slice(0, 12);
          contactsBox.append(el("div", "row wrap fleet-session-row",
            el("div", "grow",
              el("strong", "", name),
              el("small", "muted", c.mutual
                ? t("Connected", "Połączono")
                : t("Waiting for the other person’s approval", "Czeka na zgodę drugiej osoby"))),
            !offline && button(t("Withdraw", "Wycofaj"), async () => {
              const ok = await confirmModal(box, signal, {
                title: t(`Withdraw the contact with ${name}?`, `Wycofać kontakt z ${name}?`),
                body: t("Your Tets won’t be able to ask each other anything. Answers already received stay. Connecting again needs new approval from both of you.",
                  "Wasze Tety nie będą mogły się o nic pytać. Otrzymane już odpowiedzi zostają. Ponowne połączenie wymaga nowej zgody obu osób."),
                confirmLabel: t("Withdraw", "Wycofaj"),
                danger: true,
              });
              if (!ok) return;
              await runAuthorized(`${name} · ${t("Withdraw contact", "Wycofaj kontakt")}`, async () => {
                await fleet.withdrawPerson(c.id);
                contactsState.items = await fleet.personContacts();
              });
            }, "secondary")));
        }
      }
      content.append(contactsBox);
    }

    // Updates rollout and direct connections (STUN)
    if (unlocked && !offline && rolloutStatus) {
      const sysBox = el("section", "stack fleet-contacts",
        el("h3", "", t("Updates & network", "Aktualizacje i sieć")));
      const updates = rolloutStatus.updates;
      if (updates) {
        const hostName = id => hosts.find(h => h.id === id)?.name || devicesMeta[id]?.name || t("Another computer", "Inny komputer");
        const summary = updates.holder
          ? t(`${hostName(updates.holder.id)} is updating to build ${updates.holder.build}`,
            `${hostName(updates.holder.id)} aktualizuje się do wersji ${updates.holder.build}`) +
            (updates.holder.online ? "" : t(" (offline)", " (offline)"))
          : updates.busy
            ? t("A computer is updating", "Trwa aktualizacja komputera")
            : t("No updates in progress", "Brak trwających aktualizacji");
        const line = el("p", "muted", summary);
        if (updates.failedBuilds?.length) {
          const failed = updates.failedBuilds.map(build => {
            const dev = updates.failures?.find(f => f.build === build)?.device;
            const n = dev ? hostName(dev) : "";
            return n ? `${build} (${n})` : build;
          }).join(", ");
          line.append(" · ", el("span", "warning", t("Failed builds: ", "Nieudane wersje: ") + failed));
        }
        sysBox.append(line);
      }
      if (rolloutStatus.stun !== undefined) {
        const stunSw = Object.assign(el("input"), { type: "checkbox", role: "switch", checked: !!rolloutStatus.stun });
        stunSw.onchange = async () => {
          const next = stunSw.checked;
          stunSw.checked = !next;
          stunSw.disabled = true;
          await runAuthorized(`${t("Direct connections (STUN)", "Połączenia bezpośrednie (STUN)")} → ${next ? t("On", "Wł.") : t("Off", "Wył.")}`,
            () => fleet.setStun(next));
          stunSw.disabled = false;
        };
        sysBox.append(el("label", "row",
          el("span", "grow", t("Use STUN for direct connections", "Używaj STUN do połączeń bezpośrednich")),
          stunSw));
      }
      content.append(sysBox);
    }

    if (focusKey) {
      const target = content.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`);
      target?.focus();
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      clearReadings();
      if (step === "list") render();
    } else {
      void reload();
    }
  }, { signal });
  fleet.subscribe(() => { if (!signal.aborted && step === "list") void reload(); }, signal);
  fleet.signal.addEventListener("abort", () => { clearReadings(); box.close(); }, { signal });
  box.addEventListener("close", () => { controller.abort(); clearReadings(); closed?.(); }, { once: true });

  render();
  void reload();
}

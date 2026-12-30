// SPDX-License-Identifier: MPL-2.0
import { button, date, dialog, el, icon, locale, passphraseField, phoneBiometryLabel, phraseUnchecked, relTime, t, untilDate } from "./ui.js";
import { showHosts, showNewFleet } from "./new-fleet.js";
import { phraseReason } from "./integration.js";
import { addonText } from "./computer-settings.js";
import { webAddons } from "./web-addons.js";

const validId = id => typeof id === "string" && /^[\w-]{43}$/.test(id);
const loadFreshMs = 30_000;

function relDay(ts) {
  if (!ts) return t("never", "nigdy");
  const diff = Date.now() - ts;
  if (diff < 60_000) return t("just now", "przed chwilą");
  if (diff < 3_600_000) return t(`${Math.floor(diff / 60_000)}m ago`, `${Math.floor(diff / 60_000)} min temu`);
  const midnight = new Date().setHours(0, 0, 0, 0);
  if (ts >= midnight) return t("today", "dzisiaj");
  if (ts >= new Date(midnight - 1).setHours(0, 0, 0, 0)) return t("yesterday", "wczoraj");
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

async function passphraseModal(fleet, parent, signal, { title, target, description }) {
  const kind = await fleet.phraseKind(signal);
  return showModal(parent, signal, ({ box, stop, resolve }) => {
    const field = passphraseField({ submit: () => form.requestSubmit(), manager: true });
    field.show(kind);
    const error = el("p", "warning");
    error.role = "alert";
    const submit = el("button", "primary", t("Confirm", "Potwierdź"));
    const cancel = button(t("Cancel", "Anuluj"), () => resolve(null), "secondary");
    const form = el("form", "stack",
      el("h3", "", title),
      target && el("p", "fleet-target", target),
      el("p", "", description),
      field.node,
      error,
      el("div", "row end", cancel, submit));
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      error.textContent = field.problem;
      if (error.textContent) return field.focus();
      const { value } = field;
      submit.disabled = field.disabled = true;
      try {
        const res = await fleet.unlock(value, stop);
        field.clear();
        resolve(res);
      } catch (e) {
        if (stop.aborted) return;
        error.textContent = e.status === 403 ? field.wrong : phraseUnchecked;
        submit.disabled = field.disabled = false;
        field.focus();
      }
    };
    box.append(form);
    queueMicrotask(() => field.focus());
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
    // The owner's key in the vault is not a computer.
    if (d.vaulted) continue;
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
    const system = g.browsers.map(d => devicesMeta?.[d.id]?.system).find(Boolean);
    const lastActive = Math.max(0, ...g.browsers.map(d => d.lastUsed ?? 0));
    return { ...g, system, lastActive, primary, name, isUnknown, services, pins, online, blocked, someBlocked, browserOnly, household };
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
  if (c.system) items.push(c.system);
  if (c.services.has("host")) items.push(t("Runs agents", "Uruchamia agentów"));
  const isHome = c.hosts.some(d => hostMap.get(d.id)?.roles?.home === true);
  if (isHome) items.push(t("Tet home", "Dom Teta"));
  if (c.services.has("tools") && !c.services.has("host")) items.push(t("Tools for Tet", "Narzędzia dla Teta"));
  if (c.services.has("browser")) items.push(t("Remote browser", "Zdalna przeglądarka"));
  if (c.services.has("storage")) items.push(t("Stores Space files", "Przechowuje pliki Spaces"));
  if (c.household) items.push(t("Shared with household", "Udostępniony domownikom"));
  if (c.duplicateName && !c.isUnknown) items.push(c.primary.id.slice(0, 12));
  if (c.lastActive && !c.online) items.push(t(`Last active ${relDay(c.lastActive)}`, `Ostatnio aktywna ${relDay(c.lastActive)}`));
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

export function webFleet({ fleet, computers: managed, openComputerSettings, initialStep, initialMove, closed }) {
  const controller = new AbortController();
  const { signal } = controller;
  const content = el("div", "stack fleet-root");
  const box = dialog(t("Fleet", "Flota"), content);
  box.className = "computer-settings fleet";
  const release = fleet.hold?.();

  let dirStatus = null;
  let fleetView = null;
  let rolloutStatus = null;
  let offline = false;
  let needsUnlock = false;
  let noticeText = "";
  let driftText = "";
  let contactsState = { loaded: false, loading: false, error: false, items: [] };
  let step = initialStep && initialStep !== "phrase" ? initialStep : "list"; // "list" | "add-choose" | "add-host" | "add-browser" | "move" | "notme" | "restore" | "lost" | "device" | "devask" | "blocked" | "lostphrase" | "fresh"
  let addWizard = null;
  let moveAbort = null;
  let blockPoll = null; // { id, abort: AbortController }
  let restoreTarget = null;
  let lostDevice = null;
  const openKeys = new Set();
  const draftNames = new Map();
  const readings = new Map();
  let shownComputers = [];
  let sessionsOpen = false;
  let loading = true;

  function clearReadings() {
    readings.clear();
  }

  function stopMove() {
    if (!moveAbort) return;
    moveAbort.abort();
    moveAbort = null;
    try { fleet.hideMoveCode?.(); } catch {}
  }

  function stopBlockPoll() {
    if (!blockPoll) return;
    blockPoll.abort?.abort();
    blockPoll = null;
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

  const addons = webAddons(managed, signal, id => openKeys.has(shownComputers.find(c => c.hosts.some(d => d.id === id))?.key) &&
    !document.hidden && !needsUnlock && fleet.canManage(), () => { if (step === "list") render(); });

  function readAddons(c) {
    for (const d of c.hosts.filter(d => d.online && !d.blocked && d.services?.some(s => s === "host" || s === "tet"))) void addons.read(d.id);
  }

  async function switchAddon(id, name, enabled) {
    noticeText = "";
    await addons.set(id, name, enabled).catch(() => {
      if (signal.aborted) return;
      noticeText = t(`Couldn’t confirm the change to ${name}. Check the connection and try again.`,
        `Nie udało się potwierdzić zmiany dodatku ${name}. Sprawdź połączenie i spróbuj ponownie.`);
      if (step === "list") render();
    });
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
          if (fleetView.roster) dirStatus = { ...dirStatus, devices: fleetView.roster };
          else needsUnlock = true;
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
    const why = phraseReason(fleet.phraseNeeds?.() ?? [], t);
    const res = await passphraseModal(fleet, box, signal, {
      title: why ? t("Enter your Fleet passphrase", "Wpisz frazę Floty") : t("Unlock Fleet", "Odblokuj Flotę"),
      description: why || t("See your computers and sessions, and reach newly added computers. You can change access for 30 minutes.",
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
      const cmd = `curl -fsSL https://nostreka.com/install-ai.sh | sh -s -- setup${isBrowser ? " --role browser" : ""} --origin ${fleet.origin}`;
      const pair = `${isBrowser ? "nostreka-ai-browser" : "nostreka-ai"} pair --origin ${fleet.origin}`;
      const where = addWizard.computer
        ? t(`Run this on ${addWizard.computer} and sign in. Then paste its Host ID here.`,
          `Uruchom to na komputerze ${addWizard.computer} i zaloguj się. Potem wklej tu jego ID hosta.`)
        : t("Run this on the other computer and sign in. Then paste its Host ID here.",
          "Uruchom to na drugim komputerze i zaloguj się. Potem wklej tu jego ID hosta.");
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
        el("p", "muted", isBrowser
          ? t("If the remote browser is already installed there, run this to get a new Host ID.",
            "Jeśli zdalna przeglądarka jest tam już zainstalowana, uruchom to polecenie, żeby uzyskać nowe ID hosta.")
          : t("If Nostreka AI is already installed there, run this to get a new Host ID.",
            "Jeśli Nostreka AI jest tam już zainstalowana, uruchom to polecenie, żeby uzyskać nowe ID hosta.")),
        el("pre", "fleet-code", pair));
      content.append(
        el("div", "row", back),
        heading,
        noticeText && el("p", "fleet-notice", noticeText),
        driftText && el("p", "warning", driftText),
        el("p", "", where),
        isBrowser ? el("p", "muted", t("It needs Linux x86-64 and should stay on. A computer that already runs Nostreka AI works too and keeps its threads and settings.",
          "Potrzebny jest Linux x86-64, najlepiej na stale włączonym komputerze. Może to być komputer, na którym działa już Nostreka AI. Jego wątki i ustawienia się nie zmienią.")) : "",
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
      const currentBrowser = fleetView?.hosts?.find(h => h.services.includes("browser") && h.placement === "open");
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
        info.services?.includes("browser") ? el("p", "muted", currentBrowser
          ? t(`New tabs keep opening on ${currentBrowser.name}. You can change that later in Fleet.`,
            `Nowe karty nadal będą się otwierać na komputerze ${currentBrowser.name}. Możesz to później zmienić we Flocie.`)
          : t("Agents on your computers will be able to use it. You can turn that off for each computer in Fleet.",
            "Agenci na Twoich komputerach będą mogli jej używać. Możesz to wyłączyć dla każdego komputera we Flocie.")) : "",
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

  function gate(title, text, ...nodes) {
    const heading = el("h3", "", title);
    heading.tabIndex = -1;
    content.replaceChildren(heading, el("p", "muted", text), ...nodes);
    heading.focus();
  }

  function beginFresh(leak) {
    step = "fresh";
    showNewFleet({
      gate, leak, signal, signIn: fleet.signInForNewFleet,
      back() {
        step = leak ? "blocked" : "lost";
        render();
      },
    });
  }

  function renderMoveStep() {
    if (moveAbort) return;
    moveAbort = new AbortController();
    const stop = AbortSignal.any([signal, moveAbort.signal]);
    function finish() {
      stopMove();
      step = "list";
      void reload();
    }
    function showCode(initialCode, kind) {
      showHosts({ gate, fleet, stop, kind, initialCode, finish });
    }
    if (initialMove) {
      showCode(initialMove.code, initialMove.kind);
      initialMove = null;
      return;
    }
    content.replaceChildren();
    const back = button(t("← Back", "← Wstecz"), finish, "plain");
    const heading = el("h3", "", t("Move your computers", "Przenieś komputery"));
    heading.tabIndex = -1;
    const err = el("p", "warning");
    err.role = "alert";
    const submit = el("button", "primary", t("Continue", "Dalej"));
    const field = passphraseField({ submit: () => form.requestSubmit(), manager: true });
    const form = el("form", "stack",
      el("div", "row", back),
      heading,
      el("p", "muted", t("Enter your Fleet passphrase to show a code for moving your computers.",
        "Wpisz frazę Floty, żeby pokazać kod do przenoszenia komputerów.")),
      field.node,
      err,
      el("div", "row end",
        button(t("Cancel", "Anuluj"), () => { stopMove(); step = "list"; render(); }, "secondary"),
        submit));
    void fleet.phraseKind(stop).then(kind => {
      if (stop.aborted || step !== "move") return;
      field.show(kind);
      field.focus();
    }).catch(() => {
      if (stop.aborted || step !== "move") return;
      field.show("own");
      field.focus();
    });
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      err.textContent = field.problem;
      if (err.textContent) return field.focus();
      submit.disabled = field.disabled = true;
      err.textContent = "";
      try {
        const code = await fleet.showMoveCode(field.value, stop);
        if (stop.aborted) return;
        field.clear();
        showCode(code, field.kind);
      } catch (e) {
        if (stop.aborted) return;
        err.textContent = e.status === 403 ? field.wrong
          : e.status === 426 ? t("Update Nostreka on this computer first.", "Najpierw zaktualizuj Nostrekę na tym komputerze.")
            : phraseUnchecked;
        submit.disabled = field.disabled = false;
        field.focus();
      }
    };
    content.append(form);
    heading.focus();
  }

  function renderNotMe() {
    content.replaceChildren();
    const back = button(t("← Back", "← Wstecz"), () => { step = "list"; render(); }, "plain");
    const heading = el("h3", "", t("Someone has access to your account", "Ktoś ma dostęp do Twojego konta"));
    heading.tabIndex = -1;
    const oldFleet = dirStatus?.oldFleets?.[0];
    const rows = el("div", "fleet-rows",
      el("div", "fleet-row-item",
        el("span", "grow",
          el("strong", "", t("Change your account password", "Zmień hasło do konta")),
          el("small", "muted", t("This signs them out", "Wyloguje tę osobę"))),
        button(t("Change", "Zmień"), () => {
          window.open(fleet.origin + "/login#password", "_blank", "noopener,noreferrer");
        }, "primary")),
      oldFleet && el("div", "fleet-row-item",
        el("span", "grow",
          el("strong", "", t("Restore your Fleet", "Przywróć swoją Flotę")),
          el("small", "muted", t(`With your passphrase, until ${untilDate(oldFleet.until)}`,
            `Swoją frazą, do ${untilDate(oldFleet.until)}`))),
        button(t("Restore", "Przywróć"), () => {
          restoreTarget = oldFleet;
          step = "restore";
          render();
        }, "secondary")));
    content.append(
      el("div", "row", back),
      heading,
      el("p", "", t("They can’t move your computers without a code entered at each one.",
        "Nie przeniesie Twoich komputerów bez kodu wpisanego przy każdym z nich.")),
      rows);
    heading.focus();
  }

  function renderRestore() {
    content.replaceChildren();
    const target = restoreTarget ?? dirStatus?.oldFleets?.[0];
    if (!target) {
      if (loading && !dirStatus) {
        content.append(el("p", "muted", t("Loading Fleet…", "Wczytuję Flotę…")));
        return;
      }
      step = "list";
      render();
      return;
    }
    const heading = el("h3", "", t("Restore the old Fleet", "Przywróć starą Flotę"));
    heading.tabIndex = -1;
    const field = passphraseField({ submit: () => form.requestSubmit(), title: t("Old Fleet passphrase", "Fraza starej Floty") });
    const err = el("p", "warning");
    err.role = "alert";
    const submit = el("button", "primary", t("Restore", "Przywróć"));
    const cancel = button(t("Cancel", "Anuluj"), () => { restoreTarget = null; step = "list"; render(); }, "secondary");
    const form = el("form", "stack",
      heading,
      el("p", "muted", t("Its devices come back too. Computers you moved to the new one have to be moved back.",
        "Wrócą też jej urządzenia. Komputery przeniesione do nowej trzeba przenieść z powrotem.")),
      field.node,
      err,
      el("div", "row end", cancel, submit));
    const attempt = new AbortController();
    const stop = AbortSignal.any([signal, attempt.signal]);
    void fleet.phraseKind(stop, target.id).then(kind => {
      if (stop.aborted || step !== "restore") return;
      field.show(kind);
      field.focus();
    }).catch(() => {
      if (stop.aborted || step !== "restore") return;
      field.show("own");
      field.focus();
    });
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      err.textContent = field.problem;
      if (err.textContent) return field.focus();
      submit.disabled = field.disabled = true;
      err.textContent = "";
      try {
        const currentHosts = Math.max(
          fleetView?.hosts?.length ?? 0,
          (dirStatus?.devices ?? []).filter(d => d.operator && !d.pending && !d.blocked).length,
        );
        const result = await fleet.restoreFleet(field.value, target.id, stop, currentHosts);
        if (stop.aborted) return;
        field.clear();
        restoreTarget = null;
        if (result?.switched) {
          box.close();
          return;
        }
        noticeText = result?.message || t("Old Fleet restored.", "Przywrócono starą Flotę.");
        step = "list";
        await reload();
      } catch (e) {
        if (stop.aborted) return;
        err.textContent = e.status === 403 ? field.wrong : phraseUnchecked;
        submit.disabled = field.disabled = false;
        field.focus();
      }
    };
    content.append(form);
    heading.focus();
  }

  function renderLostSteps() {
    content.replaceChildren();
    const unlocked = fleet.canManage() && !needsUnlock;
    const devicesMeta = fleetView?.devices ?? {};
    const knownNames = fleet.knownNames();
    const selfId = fleet.selfId();
    const dirDevices = (dirStatus?.devices ?? []).filter(d => !d.vaulted && !d.blocked && !d.pending && d.id !== selfId);
    const kindLabel = d => {
      if (d.operator && d.services?.includes("browser")) return t("Remote browser", "Zdalna przeglądarka");
      if (d.operator) return t("Computer with agents", "Komputer z agentami");
      if (d.kind === "mobile") return t("Phone", "Telefon");
      if (d.session) return t("Web browser", "Przeglądarka");
      return t("Nostreka on a computer", "Nostreka na komputerze");
    };
    const devName = d => {
      if (unlocked) return devicesMeta[d.id]?.name || knownNames.get(d.id) || `${kindLabel(d)} (${d.id.slice(0, 4).toUpperCase()})`;
      return `${kindLabel(d)} (${d.id.slice(0, 4).toUpperCase()})`;
    };
    const pick = (title, sub, action) => {
      const btn = el("button", "fleet-pick",
        el("span", "fleet-pick-text", el("strong", "", title), sub && el("small", "muted", sub)),
        Object.assign(el("span", "muted", "›"), { ariaHidden: "true" }));
      btn.type = "button";
      btn.addEventListener("click", action);
      return btn;
    };

    if (step === "lost") {
      const heading = el("h3", "", t("What did you lose?", "Co zginęło?"));
      heading.tabIndex = -1;
      content.append(
        heading,
        el("div", "fleet-rows",
          pick(t("A device", "Urządzenie"), t("Block it without the passphrase", "Zablokujesz je bez frazy"),
            () => { step = "device"; render(); }),
          pick(t("My passphrase", "Fraza"), t("Set a new one", "Ustawisz nową"),
            () => { step = "lostphrase"; render(); })),
        el("div", "row end", button(t("Back", "Wróć"), () => { step = "list"; render(); }, "secondary")));
      heading.focus();
      return;
    }

    if (step === "device") {
      const heading = el("h3", "", t("Which device?", "Które urządzenie?"));
      heading.tabIndex = -1;
      const rows = dirDevices.length
        ? el("div", "fleet-rows", ...dirDevices.map(d => {
          const title = unlocked ? (devicesMeta[d.id]?.name || knownNames.get(d.id) || kindLabel(d)) : kindLabel(d);
          const seen = d.online ? "Online" : d.lastUsed ? t("Last seen ", "Ostatnio ") + relTime(d.lastUsed) : "Offline";
          const sub = [seen, !unlocked && "ID " + d.id.slice(0, 4).toUpperCase()].filter(Boolean).join(", ");
          return pick(title, sub, () => { lostDevice = d; step = "devask"; render(); });
        }))
        : el("p", "muted", t("No other devices in Fleet.", "Brak innych urządzeń we Flocie."));
      content.append(
        heading,
        rows,
        !unlocked && el("small", "muted", t("Unlock Fleet to see the names.", "Nazwy zobaczysz po odblokowaniu Floty.")),
        el("div", "row end", button(t("Back", "Wróć"), () => { step = "lost"; render(); }, "secondary")));
      heading.focus();
      return;
    }

    if (step === "devask") {
      const d = lostDevice;
      if (!d) { stopBlockPoll(); step = "device"; render(); return; }
      const name = devName(d);
      const plName = name.replace(/^Komputer/, "komputer").replace(/^Telefon/, "telefon");
      const heading = el("h3", "", t(`Block ${name}?`, `Zablokować ${plName}?`));
      heading.tabIndex = -1;
      const waiting = blockPoll?.id === d.id;
      const statusLine = el("p", "muted", waiting
        ? t("Confirm the block on the page that opened.", "Potwierdź blokadę na otwartej stronie.") : "");
      statusLine.role = "status";
      statusLine.hidden = !waiting;
      function startBlockPoll() {
        if (blockPoll?.id === d.id) return;
        stopBlockPoll();
        const attempt = new AbortController();
        const current = { id: d.id, abort: attempt };
        blockPoll = current;
        const stop = AbortSignal.any([signal, attempt.signal]);
        let wake = null;
        const onVis = () => { if (!document.hidden) wake?.(); };
        document.addEventListener("visibilitychange", onVis, { signal: stop });
        (async () => {
          while (!stop.aborted && blockPoll === current && step === "devask") {
            await new Promise(resolve => {
              const timer = setTimeout(() => { wake = null; resolve(); }, 2000);
              wake = () => { clearTimeout(timer); wake = null; resolve(); };
              stop.addEventListener("abort", () => { clearTimeout(timer); wake = null; resolve(); }, { once: true });
            });
            if (stop.aborted || blockPoll !== current || step !== "devask") return;
            try {
              let list = null;
              if (fleet.canManage()) {
                const view = await fleet.refresh();
                if (stop.aborted || blockPoll !== current || step !== "devask") return;
                if (Array.isArray(view?.roster)) {
                  fleetView = view;
                  dirStatus = { ...(dirStatus ?? {}), devices: view.roster };
                  list = view.roster;
                }
              }
              if (!list) {
                const st = await fleet.status(stop);
                if (stop.aborted || blockPoll !== current || step !== "devask") return;
                if (Array.isArray(st?.blockDevices)) {
                  list = st.blockDevices;
                } else if (Array.isArray(st?.devices) && st.devices.some(x => x.id !== selfId)) {
                  dirStatus = st;
                  list = st.devices;
                }
              }
              if (!list) continue;
              const row = list.find(x => x.id === d.id);
              if (!row || row.blocked === true) {
                stopBlockPoll();
                step = "blocked";
                render();
                return;
              }
            } catch {
              // A failed poll never counts as blocked.
            }
          }
        })();
      }
      content.append(
        heading,
        el("p", "", t("This device will lose access to Fleet, Tet and your computers. Data on its disk will stay.",
          "To urządzenie straci dostęp do Floty, Teta i Twoich komputerów. Dane na jego dysku zostaną.")),
        statusLine,
        el("div", "row end",
          button(t("Back", "Wróć"), () => { stopBlockPoll(); step = "device"; render(); }, "secondary"),
          button(t("Block", "Zablokuj"), () => {
            window.open(fleet.origin + "/login#block=" + d.id, "_blank", "noopener,noreferrer");
            statusLine.textContent = t("Confirm the block on the page that opened.", "Potwierdź blokadę na otwartej stronie.");
            statusLine.hidden = false;
            startBlockPoll();
          }, "primary")));
      heading.focus();
      return;
    }

    if (step === "blocked") {
      const d = lostDevice;
      if (!d) { step = "list"; render(); return; }
      const name = devName(d);
      const hasOfflineHost = (dirStatus?.devices ?? []).some(x => x.operator && !x.blocked && !x.online && x.id !== d.id);
      const heading = el("h3", "", t(`Blocked: ${name}`, `Zablokowano: ${name}`));
      heading.tabIndex = -1;
      content.append(
        heading,
        hasOfflineHost && el("p", "muted", t("One of your computers is offline. It will block this device when it reconnects.",
          "Jeden z Twoich komputerów jest offline. Zablokuje to urządzenie, gdy się połączy.")),
        d.operator && el("div", "fleet-note stack",
          el("strong", "", t("Sign it out of other services", "Wyloguj go z innych usług")),
          el("p", "", t("Agents may have left sign-ins to GitHub, model providers and other services on it. This block doesn’t cover them.",
            "Agenci mogli zostawić na nim loginy do GitHuba, dostawców modeli i innych usług. Ta blokada ich nie obejmuje."))),
        el("div", "fleet-box stack",
          el("div", "",
            el("strong", "", t("Was your Fleet passphrase on it?", "Czy była na nim fraza Floty?")),
            el("small", "muted", t("In a note or a photo, for example.", "Na przykład w notatce lub na zdjęciu."))),
          el("div", "actions",
            button(t("No", "Nie"), () => { lostDevice = null; step = "list"; void reload(); }, "secondary"),
            dirStatus?.newFleet === 1 && button(t("Yes, or not sure", "Tak lub nie wiem"), () => beginFresh(true), "secondary"))),
        el("small", "muted", t("If you find the device, unblock it with your passphrase.",
          "Jeśli urządzenie się znajdzie, odblokujesz je frazą.")));
      heading.focus();
      return;
    }

    if (step === "lostphrase") {
      const heading = el("h3", "", t("Set a new passphrase on your phone", "Ustaw nową frazę telefonem"));
      heading.tabIndex = -1;
      content.append(
        heading,
        el("p", "muted", t("You need a phone with Face ID or fingerprint turned on for Fleet.",
          "Potrzebujesz telefonu z włączonym Face ID lub odciskiem palca dla Floty.")),
        el("ol", "fleet-todo",
          el("li", "", t("On the phone, open Settings → Fleet.", "Otwórz w nim Ustawienia → Flota.")),
          el("li", "", t("Choose ", "Wybierz "), el("strong", "", t("Set a new passphrase", "Ustaw nową frazę")), ".")),
        el("div", "actions",
          dirStatus?.newFleet === 1 && button(t("I don’t have such a phone", "Nie mam takiego telefonu"), () => beginFresh(false), "secondary"),
          button(t("Back", "Wróć"), () => { step = "lost"; render(); }, "secondary")));
      heading.focus();
    }
  }

  function render() {
    if (step !== "devask") stopBlockPoll();
    // The setup screen owns the draft across visibility changes and status refreshes.
    if (step === "fresh") return;
    if (step === "move") return renderMoveStep();
    if (step === "notme") return renderNotMe();
    if (step === "restore") return renderRestore();
    if (["lost", "device", "devask", "blocked", "lostphrase"].includes(step)) return renderLostSteps();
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

    // Replacement notice (another Fleet was started on this account)
    if (dirStatus?.replacement) {
      content.append(el("section", "fleet-banner fleet-note stack",
        el("strong", "", t("A new Fleet was started on your account", "Na Twoim koncie założono nową Flotę")),
        el("p", "muted", relTime(dirStatus.replacement.at)),
        el("div", "actions",
          button(t("It wasn’t me", "To nie ja"), () => { step = "notme"; render(); }, "danger"))));
    }

    // New Fleet / Old Fleet actions
    const oldFleets = dirStatus?.oldFleets ?? [];
    const showNewFleetRow = dirStatus?.newFleet === 1 && !offline && !dirStatus?.replacement &&
      (computers.filter(c => c.hosts.length > 0).length === 0 || oldFleets.length > 0);
    if (showNewFleetRow || (oldFleets.length > 0 && !offline)) {
      const fleetRows = el("div", "fleet-rows");
      if (showNewFleetRow) {
        fleetRows.append(el("div", "fleet-row-item",
          el("span", "grow",
            el("strong", "", t("New Fleet", "Nowa Flota")),
            el("small", "muted", t("Move your computers", "Przenieś komputery"))),
          button(t("Finish", "Dokończ"), () => { step = "move"; render(); }, "primary")));
      }
      for (const oldFleet of oldFleets) {
        fleetRows.append(el("div", "fleet-row-item",
          el("span", "grow",
            el("strong", "", t("Old Fleet", "Stara Flota")),
            el("small", "muted", t(`Can be restored until ${untilDate(oldFleet.until)}`,
              `Do przywrócenia do ${untilDate(oldFleet.until)}`))),
          button(t("Restore", "Przywróć"), () => {
            restoreTarget = oldFleet;
            step = "restore";
            render();
          }, "secondary")));
      }
      content.append(fleetRows);
    }

    // Locked state banner + new computer check
    if (!unlocked && supported && !offline) {
      const unknownApprovedHost = dirDevices.some(d => d.operator && !d.pending && !d.blocked &&
        !d.services?.includes("browser") && !knownNames.has(d.id));
      const why = phraseReason(fleet.phraseNeeds?.() ?? [], t);
      content.append(el("div", "fleet-banner row wrap",
        el("span", "grow", why || (unknownApprovedHost
          ? t("A new computer is available. Unlock Fleet to use it here.",
            "Dostępny jest nowy komputer. Odblokuj Flotę, żeby z niego korzystać.")
          : t("Unlock Fleet to manage computers, roles and sessions.",
            "Odblokuj Flotę, żeby zarządzać komputerami, rolami i sesjami."))),
        button(why ? t("Enter passphrase", "Wpisz frazę") : t("Unlock Fleet", "Odblokuj Flotę"), unlockNow, "primary")));
    }

    // Fleet security notices (device added or passphrase changed from another device)
    const seenEventsKey = "nostreka.fleet.seenEvents";
    const allEvents = dirStatus?.fleetEvents ?? [];
    let seenEvents = [];
    try { seenEvents = JSON.parse(localStorage.getItem(seenEventsKey)) ?? []; } catch {}
    // Once a new device is blocked, there is nothing left to do about it.
    const fleetEvents = allEvents.filter(e => !seenEvents.includes(e.id) &&
      !dirDevices.some(d => d.id === e.deviceId && d.blocked));
    for (const ev of fleetEvents) {
      const dismissEvent = () => {
        // Keep only what Connect still lists.
        localStorage.setItem(seenEventsKey, JSON.stringify(allEvents.map(e => e.id)
          .filter(id => id === ev.id || seenEvents.includes(id))));
        render();
      };
      if (ev.kind === "device-added") {
        const addedName = (ev.deviceId && devicesMeta[ev.deviceId]?.name) || ev.deviceId?.slice(0, 12) || t("New device", "Nowe urządzenie");
        const addedDev = dirDevices.find(d => d.id === ev.deviceId);
        content.append(el("section", "fleet-banner stack",
          el("strong", "", t("New device in your Fleet", "Nowe urządzenie we Flocie")),
          el("p", "muted", `${addedName}, ${relDay(ev.at)}`),
          el("div", "actions",
            addedDev && button(t("Block", "Zablokuj"), () => blockDevices(addedName, [addedDev]), "danger"),
            button(t("It’s me", "To ja"), dismissEvent, "secondary"))));
      } else if (ev.kind === "passphrase-changed") {
        const actorName = ev.actorId && devicesMeta[ev.actorId]?.name;
        content.append(el("section", "fleet-banner stack",
          el("strong", "", t("Fleet passphrase was changed", "Fraza Floty została zmieniona")),
          el("p", "muted", actorName ? `${actorName}, ${relDay(ev.at)}` : relDay(ev.at)),
          el("div", "actions", button(t("OK", "OK"), dismissEvent, "secondary"))));
      }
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
    } else if (!computers.length && !unlocked) {
      // The banner above says how to see them.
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

          // One remote browser serves every computer, so the offer ends with the first one.
          if (supported && !hasRemoteBrowser && !c.household && !c.blocked && c.pins.some(p => p.services.includes("host"))) {
            body.append(c.system === "macOS"
              ? el("p", "muted", t("Remote tabs can’t run on a Mac. To use a Linux computer, choose Add computer → Remote browser.",
                "Zdalne karty nie działają na Macu. Aby użyć komputera z Linuksem, wybierz Dodaj komputer → Zdalna przeglądarka."))
              : el("div", "row", el("span", "grow", t("Remote tabs", "Zdalne karty"),
                  el("small", "muted", c.online
                    ? t("Keep pages open here for you and your agents, on all your devices.",
                      "Trzymaj tu otwarte strony dla siebie i agentów, na wszystkich urządzeniach.")
                    : t("This computer is offline. Turn it on before you set them up.", "Ten komputer jest offline. Włącz go przed konfiguracją."))),
                button(t("Set up…", "Skonfiguruj…"), () => {
                  step = "add-browser";
                  addWizard = { kind: "browser", stage: 1, id: "", name: "", error: "", computer: c.name };
                  render();
                }, "secondary")));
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
          for (const [index, d] of c.hosts.entries()) {
            const rows = d.online ? addons.list(d.id) : [];
            if (!rows.length) continue;
            const name = devicesMeta[d.id]?.name ?? (d.name && d.name !== d.id.slice(0, 12) ? d.name : c.pins.find(p => p.id === d.id)?.name);
            body.append(el("strong", "", t("Add-ons", "Dodatki") +
              (c.hosts.length > 1 ? " · " + (name || t(`Installation ${index + 1}`, `Instalacja ${index + 1}`)) : "")));
            for (const addon of rows) {
              const text = addonText(addon, t);
              const sw = Object.assign(el("input"), { type: "checkbox", role: "switch", checked: addon.enabled,
                disabled: addon.pending || (addon.state === "invalid" && !addon.enabled) });
              sw.dataset.focusKey = `addon:${d.id}:${addon.name}`;
              sw.onchange = () => switchAddon(d.id, addon.name, sw.checked);
              body.append(el("label", "row", el("span", "grow", addon.name,
                el("small", ["failed", "invalid"].includes(addon.state) ? "warning" : "muted", text.state),
                text.access ? el("small", "muted", text.access) : null), sw));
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

    if (unlocked) {
      const phoneKeyDevs = (dirStatus?.devices ?? []).filter(d => !d.pending && !d.blocked && !d.operator && d.phoneKey);
      const phoneSummary = phoneKeyDevs.length
        ? phoneKeyDevs.map(d => `${devicesMeta[d.id]?.name || t("Phone", "Telefon")}, ${phoneBiometryLabel(d.phoneKey)}`).join(" · ")
        : t("Sets a new passphrase if you lose this one. Turn it on in Settings → Fleet on your phone.",
          "Ustawi nową frazę, gdy zgubisz obecną. Włącz w Ustawienia → Flota na telefonie.");
      const agentHostsCount = hosts.filter(h => h.services.includes("host")).length;
      content.append(el("section", "stack",
        el("h3", "", t("Getting back in", "Odzyskiwanie dostępu")),
        el("div", "fleet-rows",
          el("div", "fleet-row-item",
            el("span", "grow",
              el("strong", "", t("Passphrase", "Fraza")),
              el("small", "muted", t("You’ll need it to open Fleet on a new device. We can’t recover it.",
                "Otworzysz nią Flotę na nowym urządzeniu. Nie możemy jej odzyskać.")))),
          el("div", "fleet-row-item",
            el("span", "grow",
              el("strong", "", t("Phone", "Telefon")),
              el("small", "muted", phoneSummary)),
            phoneKeyDevs.length > 0 && el("span", "badge", t("On", "Włączony"))),
          el("div", "fleet-row-item",
            el("span", "grow",
              el("strong", "", t("Without either", "Bez frazy i telefonu")),
              el("small", "muted", t("You start a new Fleet. Conversations stay on your computers.",
                "Założysz nową Flotę. Rozmowy zostaną na komputerach."))))),
        agentHostsCount === 1 && el("div", "fleet-note stack",
          el("strong", "", t("You have one computer with agents", "Masz jeden komputer z agentami")),
          el("p", "", t("If you lose it, your conversations and files are gone. Back it up.",
            "Jeśli go stracisz, przepadną rozmowy i pliki. Rób jego kopię zapasową."))),
        el("div", "actions",
          button(t("I lost something", "Coś zginęło"), () => { step = "lost"; render(); }, "secondary"))));
    } else if (dirDevices.length > 0) {
      content.append(el("div", "actions",
        button(t("I lost something", "Coś zginęło"), () => { step = "lost"; render(); }, "secondary")));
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
  fleet.signal.addEventListener("abort", () => { stopMove(); stopBlockPoll(); clearReadings(); box.close(); }, { signal });
  box.addEventListener("close", () => { stopMove(); stopBlockPoll(); controller.abort(); clearReadings(); closed?.(); release?.(); }, { once: true });

  render();
  void reload();
  if (initialStep === "phrase") void unlockNow();
}

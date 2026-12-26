// SPDX-License-Identifier: MPL-2.0
// Browser sign-ins by computer, still followed after leaving Providers and coming back.
const signIns = new Map();

// What an add-on may read and why it does or doesn't run, from `addons.list` of its computer.
export function addonText({ name, access, state }, t) {
  const reads = access?.map(scope => ({
    "threads:read": t("thread titles, status and questions", "tytuły, stan i pytania wątków"),
    "tet:read": t("Tet’s status", "stan Teta"),
  })[scope] ?? scope);
  return {
    access: !reads ? "" : reads.length ? t("Can read: ", "Może czytać: ") + reads.join(", ")
      : t("Reads nothing from Nostreka", "Nie czyta niczego z Nostreki"),
    state: {
      off: t("Off", "Wyłączony"),
      running: t("Running", "Działa"),
      starting: t("Starting…", "Uruchamia się…"),
      waiting: t("Waiting for Tet home", "Czeka na połączenie z domem Teta"),
      failed: t(`Not running. Nostreka AI will try again. To see why, run on the computer with the add-on: nostreka-ai addon logs ${name}`,
        `Nie działa. Nostreka AI spróbuje ponownie. Przyczynę pokaże na komputerze z dodatkiem: nostreka-ai addon logs ${name}`),
      invalid: t("Can’t run. Its folder or addon.json is missing or invalid.",
        "Nie może działać. Brakuje folderu dodatku lub poprawnego pliku addon.json."),
    }[state] ?? "",
  };
}

export function computerSettings({
  get, element, button, option, message, t, locale, show, selection, select, otherComputers,
  openPanel, refreshLimits, openSignIn, copy, authorize, openIntegrations, microphone,
  isShown = id => !get("panel-" + id).hidden,
}) {
  const providerDetails = get("providerDetails");
  const providerList = get("providerList");
  const refreshManagement = get("refreshManagement");
  let managementKey, chipsKey, channelKey, computer, page, panel, auth;
  let latestReadId = 0, reading = false;
  let mcpSession, mcpView;
  let storageSession, storageView, dictationSession, dictationView;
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
    error: t("Unavailable", "Niedostępny"),
    checking: t("Checking…", "Sprawdzam…"),
  };
  const problems = {
    signIn: t("Sign in with this provider’s CLI or correct its key in Seszat on this computer, then check again.",
      "Zaloguj się w CLI tego dostawcy albo popraw jego klucz w Seszat na tym komputerze i sprawdź ponownie."),
    credentials: t("Couldn’t read the saved sign-in on this computer. Sign in again.",
      "Nie udało się odczytać zapisanego logowania na tym komputerze. Zaloguj się ponownie."),
    keychain: t("Couldn’t read the saved sign-in on this computer. Unlock its keychain and check again, or sign in again.",
      "Nie udało się odczytać zapisanego logowania na tym komputerze. Odblokuj pęk kluczy i sprawdź ponownie albo zaloguj się jeszcze raz."),
    tokenSharing: t("ChatGPT isn’t sharing access with Codex. Sign in again and allow it.",
      "ChatGPT nie udostępnia Codexowi dostępu. Zaloguj się ponownie i wyraź na to zgodę."),
    path: t("The CLI file set for this provider is missing or can’t run. Correct its path in Seszat on this computer.",
      "Brakuje pliku CLI ustawionego dla tego dostawcy albo nie da się go uruchomić. Popraw jego ścieżkę w Seszat na tym komputerze."),
    plan: t("This account needs a paid plan. Upgrade it or sign in with another one.",
      "To konto wymaga płatnego planu. Zmień plan albo zaloguj się na inne konto."),
    server: t("Couldn’t reach this provider’s server. Check that it’s running and its address in Seszat is correct.",
      "Brak połączenia z serwerem tego dostawcy. Sprawdź, czy działa i czy jego adres w Seszat jest poprawny."),
    blocked: t("macOS blocks this CLI. Reinstall it on this computer.",
      "macOS blokuje to CLI. Zainstaluj je od nowa na tym komputerze."),
    timeout: t("The provider didn’t respond in time.", "Dostawca nie odpowiedział na czas."),
    failed: t("The CLI is installed but doesn’t work. If checking again doesn’t help, reinstall it on this computer.",
      "CLI jest zainstalowane, ale nie działa. Jeśli ponowne sprawdzenie nie pomoże, zainstaluj je od nowa na tym komputerze."),
    unverified: t("Couldn’t confirm the sign-in.", "Nie udało się potwierdzić logowania."),
    unknown: t("The provider reports a problem. See the details in Seszat on this computer.",
      "Dostawca zgłasza problem. Szczegóły zobaczysz w Seszat na tym komputerze."),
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
          readUsage = managedUsage(this.details, { panel, signal, others: otherComputers(signal), refreshLimits });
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
    dictation: {
      details: get("dictationDetails"),
      requires: ["dictation.state", "dictation.choose"],
      read: readDictation,
      clear() {
        dictationSession?.abort();
        dictationSession = dictationView = null;
        get("dictationDetails").replaceChildren();
      },
    },
  };

  function closePage(target) {
    target.details.hidden = true;
    target.clear();
  }

  function closeManagement() {
    const previous = panel;
    panel = null;
    previous?.close();
    Object.values(managedPages).forEach(closePage);
    refreshManagement.disabled = false;
  }

  const holdsSecret = target => Array.from(target.details.querySelectorAll('input[type="password"]')).some(field => field.value);

  function renderManagement() {
    const section = Object.keys(managedPages).find(isShown);
    // A page with a typed secret stays with its channel while the person looks at another section.
    const holding = panel && Object.values(managedPages).some(holdsSecret);
    if (!section) {
      if (holding) return;
      if (page) closeManagement();
      page = managementKey = chipsKey = null;
      // The desktop page searches closed sections too. Keep no computer names there after Fleet is locked.
      get("managementHosts").replaceChildren();
      return;
    }
    const next = managedPages[section];
    if (page !== next) {
      next.details.before(get("managementHeader"));
      next.details.after(get("managementFooter"));
    }
    const { hosts, selectedComputer, key, route, allow } = selection(section);
    const chips = JSON.stringify([selectedComputer, hosts]);
    if (chipsKey !== chips) {
      chipsKey = chips;
      get("managementHosts").replaceChildren(...hosts.map(({ id, name }) => {
        const chip = button(name, () => { select(id); renderManagement(); });
        chip.className = "chip";
        chip.setAttribute("aria-pressed", String(selectedComputer === id));
        return chip;
      }));
    }
    if (managementKey === key) return;
    managementKey = key;
    computer = selectedComputer;
    const channel = JSON.stringify([selectedComputer, route?.id]);
    const keep = holding && channel === channelKey;
    if (!keep) closeManagement();
    else if (!holdsSecret(page)) closePage(page);
    channelKey = channel;
    page = next;
    message("managementStatus", "");
    const access = get("managementAccess");
    access.replaceChildren();
    if (!allow(access, page, managementUnavailable)) return keep && closeManagement();
    if (keep && holdsSecret(page)) return;
    const current = keep ? panel : panel = openPanel(route?.id, state => {
      if (panel === current) for (const target of Object.values(managedPages)) target.notify?.(state);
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
    message("managementStatus", t("Can’t reach this computer’s settings. Check the connection, update Nostreka AI on it and try again. Shared computers require the environment owner.",
      "Brak dostępu do ustawień komputera. Sprawdź połączenie, zaktualizuj na nim Nostreka AI i spróbuj ponownie. Na wspólnym komputerze wymagany jest dostęp właściciela środowiska."), true);
  }

  const providerTools = get("providerTools");
  const providerDialog = get("providerDialog");
  const autoUpdate = get("autoUpdateProviders");
  let setup, progressTimer;
  const updating = row => ["queued", "running"].includes(row.updateState?.status);
  const installing = state => ["downloading", "extracting", "verifying"].includes(state?.phase);
  // The computer still checks a new CLI after its installer finishes. A CLI removed later must not look like that.
  const checkingCli = row => row.problem === "checking" || (!row.installed && row.install?.phase === "succeeded"
    && Date.now() < setup.installs.get(row.instanceId));

  autoUpdate.addEventListener("change", async () => {
    const current = panel, checked = autoUpdate.checked;
    const saved = await providerAction("setHostSettings", { autoUpdateProviders: checked }, false);
    if (panel === current && !saved) autoUpdate.checked = !checked;
  });

  function waitingForSignIn(rows) {
    const signIn = signIns.get(computer);
    if (!signIn || Date.now() >= signIn.until) return false;
    const row = rows.find(row => row.instanceId === signIn.instanceId);
    if (!row?.enabled || row.applicationOnly || row.driver !== "acpRegistry") return false;
    const { action, status, canAuthenticate, canLogout } = row.auth;
    if (status === "authenticated" || canLogout) return false;
    return action ? action.elicitationId === signIn.elicitationId : !canAuthenticate;
  }

  async function readProviders(refresh, current = panel, capabilities, background = false) {
    if (capabilities?.methods.includes("createProviderInstance")) {
      setup = { pending: new Map(), errors: new Map(), items: new Map(), installs: new Map() };
    }
    if (background && reading) {
      setup.refreshPending = true;
      return;
    }
    const readId = ++latestReadId;
    if (progressTimer) clearTimeout(progressTimer);
    const signIn = setup && signIns.get(computer);
    // After a timed-out probe, cached snapshots alone may never offer another link.
    const probe = !!signIn && Date.now() >= signIn.refreshAt;
    if (probe) {
      signIn.refreshAt = Infinity;
      signIn.until = Math.max(signIn.until, Date.now() + 30_000);
    }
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
        current.request("listProviders", { refresh: refresh || probe }),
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
        const waiting = waitingForSignIn(rows);
        if (!waiting) signIns.delete(computer);
        for (const { instanceId, install, installed } of rows) {
          if (installed) setup.installs.delete(instanceId);
          else if (installing(install)) setup.installs.set(instanceId, Infinity);
          else if (setup.installs.get(instanceId) === Infinity) setup.installs.set(instanceId, Date.now() + 60_000);
        }
        const maintaining = rows.some(row => updating(row) || installing(row.install) || checkingCli(row));
        if (maintaining || waiting) {
          progressTimer = setTimeout(() => {
            if (panel !== current || !setup || (!maintaining && Date.now() >= signIns.get(computer)?.until)) return;
            readProviders(false, current, null, true);
          }, maintaining ? 2000 : 4000);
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
    return JSON.stringify([row.status, row.auth.status, row.auth.canAuthenticate, row.auth.canLogout,
      row.auth.action?.elicitationId, row.updateState, row.install, row.installed, row.version, row.versionAdvisory,
      row.problem, checkingCli(row), setup.pending.get(row.driver), setup.errors.get(row.instanceId)]);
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
      if (current === panel && method === "provider.install.start") setup.installs.set(instanceId, Infinity);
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
    const active = installing(install);
    // After Update is pressed, the computer hasn't said yet whether it waits or runs.
    const checking = !updating(row) && (pending === "update" || (!pending && !active && checkingCli(row)));
    const running = updating(row) || checking;
    const failed = install?.phase === "failed" || updateState?.status === "failed";
    if (running || active || pending) {
      const progress = element("div");
      progress.className = "provider-progress";
      progress.setAttribute("role", "status");
      const label = checking ? t("Checking…", "Sprawdzam…") : running ? updateState?.status === "queued" ? t("Queued", "W kolejce") : t("Updating…", "Aktualizuję…")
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
      if (url?.protocol === "https:") actions.append(button(t("Setup guide", "Instrukcja"), () => openSignIn(url.href)));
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
      notice.textContent = t("Working…", "W toku…");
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
      if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
      const current = panel;
      const accept = () => providerAction("server.acceptAcpRegistryUrlAuth", { instanceId, elicitationId: action.elicitationId });
      if (current.authorize) {
        // A passphrase prompt or a network round trip can consume browser user activation.
        if (!await current.authorize() || current !== panel || !providerList.contains(item)) return;
        const link = element("a", t(`Sign in at ${url.origin}`, `Zaloguj się na ${url.origin}`));
        Object.assign(link, { href: url.href, target: "_blank", rel: "noopener noreferrer" });
        const box = element("div");
        box.className = "auth actions";
        box.append(link, button(t("Cancel", "Anuluj"), endAuth));
        item.append(box);
        auth = { box };
        configureActions();
        link.addEventListener("click", event => {
          if (current !== panel || auth?.box !== box) return event.preventDefault();
          auth = null;
          box.hidden = true;
          void accept();
        });
        link.focus();
      } else if (window.confirm(t(`Open ${url.origin} to sign in?`, `Otworzyć ${url.origin}, żeby się zalogować?`))) {
        openSignIn(url.href);
        await accept();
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

  async function readMcp(refresh, current, capabilities) {
    refreshManagement.disabled = true;
    message("managementStatus", t("Checking…", "Sprawdzam…"));
    try {
      if (!mcpView) {
        const { signal } = mcpSession = new AbortController();
        const { mcpServers } = await import("./mcp-servers.js");
        if (panel !== current) return;
        mcpView = mcpServers(get("mcpDetails"), { signal, openIntegrations, methods: capabilities.methods,
          call: (method, input) => current.request(method, input),
          authorize });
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

  async function readDictation(refresh, current) {
    refreshManagement.disabled = true;
    message("managementStatus", t("Checking…", "Sprawdzam…"));
    try {
      if (!dictationView) {
        const { signal } = dictationSession = new AbortController();
        const { dictationSettings } = await import("./dictation-setup.js");
        if (panel !== current) return;
        dictationView = dictationSettings(get("dictationDetails"), { signal, microphone, openLink: openSignIn,
          call: (method, input) => current.request(method, input) });
      }
      await dictationView.load();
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
    const state = missingSdk ? "missingSdk" : !enabled || status === "disabled" ? "disabled"
      : row.problem === "checking" ? "checking" : !installed ? "missing"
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
    const busy = setup && enabled && !row.applicationOnly && (updating(row) || installing(row.install) || checkingCli(row) || setup.pending.has(driver));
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
        // Signing in can't help a CLI or server that doesn't work.
        const broken = ["failed", "timeout", "blocked", "server"].includes(row.problem);
        (again || broken ? menu : actions).append(button(again ? t("Sign in again", "Zaloguj ponownie") : t("Sign in", "Zaloguj"), entry.login));
      }
    }
    // Not installed and signed out already say what is wrong, unless there is a more exact reason.
    const reason = ["error", "warning"].includes(state) || ["path", "tokenSharing"].includes(row.problem) ? problems[row.problem]
      : state === "login" && row.problem && !row.auth.canAuthenticate && !row.auth.action ? problems.signIn : null;
    if (!busy && reason) {
      const hint = element("small", reason);
      hint.className = "provider-hint";
      item.append(hint);
      if (!row.applicationOnly) actions.append(button(t("Check again", "Sprawdź ponownie"), () => readProviders(true)));
    }
    if (enabled && !row.applicationOnly && row.auth.canLogout) menu.append(button(t("Sign out", "Wyloguj"), () =>
      providerAction("provider.auth.logout", { instanceId })));
    if (actions.childElementCount) item.append(actions);
    if (!busy && menu.childElementCount) item.append(more);
    if (missingSdk) {
      const hint = element("div");
      hint.className = "limits";
      hint.append(element("p", t("Claude Code needs its SDK. Run this command on the selected computer, then restart Nostreka AI on it.",
        "Claude Code potrzebuje swojego SDK. Uruchom to polecenie na wybranym komputerze, a potem uruchom na nim ponownie Nostreka AI.")),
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
        const reset = w.resetsAt && new Date(w.resetsAt).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });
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
      const result = await current.request(method, input);
      if (current !== panel) return false;
      if (method === "server.acceptAcpRegistryUrlAuth" && result?.accepted && setup) {
        const now = Date.now();
        const deadline = Date.parse(result.openUntil ?? "");
        const tracked = Number.isFinite(deadline);
        // Allow one cached read after the host closes the link and offers a retry.
        const until = tracked ? deadline + 4000 : now + 90_000;
        signIns.set(computer, { ...input, refreshAt: tracked ? Infinity : now + 60_000,
          until: Math.min(until, current.criticalUntil ?? Infinity) });
        await readProviders(false);
      } else if (refresh) await readProviders(true);
      return true;
    } catch (error) {
      if (current === panel) {
        if (method === "provider.auth.subscribe") endAuth();
        if (error.name === "AbortError") return false;
        message("managementStatus", t("Couldn’t complete the action. Check the computer and try again.",
          "Nie udało się wykonać tej czynności. Sprawdź komputer i spróbuj ponownie."), true);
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
        openSignIn(address);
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
        copy(code.textContent)));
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

  return { managedPages, renderManagement, closeManagement };
}

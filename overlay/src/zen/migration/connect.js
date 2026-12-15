// SPDX-License-Identifier: MPL-2.0
"use strict";

const Hosts = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
const { sync, statusTopic } = ChromeUtils.importESModule("resource:///modules/NostrekaSync.sys.mjs");

const get = id => document.getElementById(id);
const collections = { bookmarks: "Bookmarks", history: "Browsing history" };
const serviceNames = { host: "Conversations and agents", tet: "Tet", tools: "Allow Tet to run tasks here" };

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
    locked: "Couldn’t unlock Connect for this profile. Reopen the browser and try again.",
    denied: "Access was removed. Disconnect before signing in again.",
    full: "The shared data is too large for this Connect server.",
    upgrade: "Update Nostreka to sync this account. Your local changes are saved.",
    limited: "Connect reached a limit. Your changes stay on this computer and sync will retry.",
  };
  let step = "sign-in";
  let recovery = false;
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
        recovery = result.recovery;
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
      error = failure || {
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
  get("restore").addEventListener("click", () => {
    const key = get("key").value.trim();
    if (!key) return get("key").focus();
    get("key").value = "";
    run(() => {
      if (step === "pending" && sync.signIn && recovery) return sync.recover(key);
    }, "Recovering access…", "Couldn’t recover access. Check the key and account, then try again.");
  });

  function renderEnrollment() {
    const joining = sync.signIn;
    get("setup").hidden = !!joining || sync.connected;
    get("joining").hidden = !joining;
    get("linked").hidden = !sync.connected;
    get("next").disabled = sync.status === "locked";
    if (!joining) {
      step = "sign-in";
      recovery = false;
    }
    get("signIn").hidden = get("openSignIn").hidden = step !== "sign-in";
    get("first").hidden = get("start").hidden = step !== "first";
    get("pending").hidden = step !== "pending";
    get("recover").hidden = !recovery || step !== "pending";
    if (get("recover").hidden) {
      get("recover").open = false;
      get("key").value = "";
    }
    message("phrase", step === "pending" ? joining.phrase : "");
    message("pendingId", step === "pending" ? joining.id : "");
    message("address", sync.origin || "");
    message("sidebarHint", sync.pendingSidebar ? "Sidebar access granted. Open Sync to review what to share." : "");
    get("identity").hidden = !sync.canApprove;
    message("ownPhrase", sync.identity?.phrase || "");
    message("ownId", sync.identity?.id || "");
    get("disconnect").disabled = !sync.canDisconnect;
    const pending = sync.pendingRevocations + sync.services.filter(r => r.pending).length;
    message("revocations", pending ? `Pending revocations (${pending}). Keep the issuing hosts online until cleanup finishes.` : "");
  }

  get("disconnect").addEventListener("click", () => {
    if (window.confirm("Disconnect this computer and remove the operators it approved? Downloaded data stays here.")) {
      run(() => sync.disconnect());
    }
  });

  function operators() {
    return sync.devices.filter(d => d.operator && d.approvedBy === sync.identity.id);
  }

  function deviceName(id) {
    const devices = sync.devices;
    const device = devices.find(d => d.id === id);
    if (!device) return "Device " + id.slice(0, 8);
    return devices.some(d => d.id !== id && d.name === device.name)
      ? `${device.name} · ${id.slice(0, 8)}` : device.name;
  }

  // An operator offers services to this manager. A browser receives services
  // from operators this manager approved. Tools always go to another Tet home.
  function offers(device) {
    const result = [];
    const trusted = operators();
    for (const host of device.operator ? [device] : trusted) {
      const services = host.services || [];
      const name = device.operator ? host.name : deviceName(host.id);
      for (const service of ["host", "tet"]) {
        if (services.includes(service)) {
          result.push({ host: host.id, service, label: serviceNames[service], name });
        }
      }
      if (device.operator && services.length === 2 && services.includes("host") && services.includes("tools")) {
        for (const home of trusted) {
          if (home.id !== host.id && home.services?.includes("tet")) {
            result.push({ host: host.id, service: "tools", device: home.id, label: serviceNames.tools, name: deviceName(home.id) });
          }
        }
      }
    }
    return result.filter(entry => sync.canGrantServices([entry]));
  }

  let request;
  let requestsKey;
  let approvalKey;
  function renderRequests() {
    const pending = signedIn() && sync.canApprove ? sync.pending : [];
    const select = get("request");
    const next = pending.find(item => item.id === select.value) || pending[0];
    const key = JSON.stringify(pending.map(d => [d.id, d.name]));
    if (key !== requestsKey) {
      requestsKey = key;
      select.replaceChildren(...pending.map((d, i) => option(pending.length > 1 ? `${i + 1}. ${d.name}` : d.name, d.id)));
      if (next) select.value = next.id;
    }
    get("add").hidden = !next;
    const choices = next ? offers(next) : [];
    // The confirmation also covers the request type, address and exact services.
    const decision = JSON.stringify([next, choices]);
    if (decision !== approvalKey) {
      approvalKey = decision;
      request = next;
      for (const input of get("add").querySelectorAll("input")) input.checked = false;
      get("shareOrigin").value = "";
      get("includeHost").open = false;
      message("approveStatus", "");
      message("matchPhrase", next?.phrase || "");
      get("offers").replaceChildren();
      const homes = [];
      for (const choice of choices) {
        if (next.web && choice.service === "tet") {
          homes.push(option(choice.name, choice.host));
          continue;
        }
        const label = element("label");
        label.className = "choice";
        const input = element("input");
        input.type = "checkbox";
        input.value = JSON.stringify({ host: choice.host, service: choice.service, device: choice.device });
        label.append(input, choice.label + " · ", element("bdi", choice.name));
        get("offers").append(label);
      }
      get("webTet").replaceChildren(option("No access to Tet", ""), ...homes);
      get("webHome").hidden = !homes.length;
    }
    if (!next) return;
    const browser = !next.operator && !next.web;
    const local = sync.localPair?.id === next.id ? sync.localPair : null;
    message("localMatch", local ? "Local pairing phrase · " + local.phrase : "");
    message("requestType", next.operator
      ? "Trust this operator to offer services. Choose what this computer can use. The operator gets no sidebar or device management access."
      : next.web ? "Web access · All browsers signed in to this account can use the selected services, read conversations and run agents on selected computers."
        : "Browser · Choose what this device can access. Conversation access also lets it run agents.");
    message("webOrigin", next.webOrigin ? "Check this web address · " + next.webOrigin : "");
    get("toolsHint").hidden = !choices.some(item => item.service === "tools");
    get("noOffers").hidden = !next.web || !!choices.length;
    get("webTet").disabled = !next.web || get("webHome").hidden;
    if (get("webTet").disabled) get("webTet").value = "";
    get("permissions").hidden = !browser;
    get("includeHost").hidden = !browser || !Hosts.host.enabled || !Hosts.host.ready;
    if (get("includeHost").hidden || !get("includeHost").open) get("shareHost").checked = false;
    get("hostOffer").hidden = !get("shareHost").checked;
    get("includeSidebar").hidden = !browser || !sync.sharing;
    if (get("includeSidebar").hidden) get("shareSidebar").checked = false;
    get("includeCollections").hidden = !get("shareSidebar").checked;
    for (const name of Object.keys(collections)) {
      const box = get(name === "bookmarks" ? "shareBookmarks" : "shareHistory");
      box.disabled = !get("shareSidebar").checked || !sync.access(name, next.id).canGrant;
      if (box.disabled) box.checked = false;
    }
    const chosen = next.operator || get("shareSidebar").checked || get("manager").checked ||
      get("shareHost").checked || get("offers").querySelector(":checked") || get("webTet").value;
    const selected = Array.from(get("offers").querySelectorAll(":checked"), input => JSON.parse(input.value));
    const conflicting = !sync.canGrantServices(selected);
    get("homeConflict").hidden = !conflicting;
    get("approve").disabled = conflicting || !next.phrase || !get("matches").checked || !chosen || !!pollError ||
      (!!local && (!next.operator || local.phrase !== next.phrase));
  }

  get("add").addEventListener("change", renderRequests);
  get("includeHost").addEventListener("toggle", renderRequests);
  get("approve").addEventListener("click", () => {
    const selected = request;
    const checked = Array.from(get("add").querySelectorAll("input:checked"));
    const home = get("webTet").value;
    const address = get("shareHost").checked ? get("shareOrigin").value.trim() : "";
    if (get("shareHost").checked) {
      const url = URL.parse(address);
      if (url?.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
        message("approveStatus", "Enter this host’s HTTPS address without a path.", true);
        get("shareOrigin").focus();
        return;
      }
    }
    run(async () => {
      renderRequests();
      if (!selected || selected !== request || get("approve").disabled ||
          home !== get("webTet").value || checked.some(box => !box.checked)) return;
      const services = Array.from(get("offers").querySelectorAll(":checked"), input => JSON.parse(input.value));
      if (selected.web && home) services.push({ host: home, service: "tet" });
      await sync.approve(selected.id, {
        phrase: selected.phrase, trustOperator: !!selected.operator, services,
        sidebar: get("shareSidebar").checked, manager: get("manager").checked,
        bookmarks: get("shareBookmarks").checked, history: get("shareHistory").checked,
        address: get("shareHost").checked ? address : "",
      });
    }, "Approving…", "Couldn’t approve. Check the request, permissions and host connection.");
  });

  function manage(device) {
    const panel = element("details");
    panel.dataset.id = device.id;
    panel.append(element("summary", "Manage access"));
    function row(name, label, action) {
      const item = element("div");
      item.className = "row";
      item.append(element("bdi", name));
      if (action) {
        const control = button(label, action);
        control.setAttribute("aria-label", `${label} · ${name} · ${device.name}`);
        item.append(control);
      } else item.append(element("p", label));
      panel.append(item);
    }
    if (device.sidebar && !device.here && !device.operator && !device.web) {
      for (const [name, title] of Object.entries(collections)) {
        const { granted, canGrant } = sync.access(name, device.id);
        if (granted && device.manager) {
          row(title, "Granted · Remove this manager to revoke access");
        } else if (canGrant) {
          row(title, granted ? "Revoke" : "Grant", () => {
            if (window.confirm(granted
              ? `Revoke ${title} for ${device.name}? Downloaded data stays on the device.`
              : `Give ${device.name} access to ${title}? They must also turn it on in Sync.`)) {
              run(() => sync.setCollection(name, device.id, !granted));
            }
          });
        } else if (granted) row(title, "Granted");
      }
    }
    const routes = sync.services.filter(r => device.operator
      ? r.host === device.id && r.service === "tools" : r.device === device.id);
    const hasTet = routes.some(r => !r.pending && r.service === "tet");
    for (const route of routes) {
      const peer = deviceName(device.operator ? route.device : route.host);
      const name = `${serviceNames[route.service]} · ${peer}`;
      if (route.pending) row(name, "Revocation pending");
      else row(name, "Revoke", () => {
        if (window.confirm(`Revoke ${name} for ${device.name}? Independent pairings stay connected.`)) {
          run(() => sync.revoke(route.id));
        }
      });
    }
    // The recipient only accepts routes signed by itself or its approver.
    if (device.here || device.approvedBy === sync.identity.id) {
      for (const { host, service, device: target, label, name } of offers(device)) {
        if (device.operator && service !== "tools") continue;
        if (device.web && service === "tet" && hasTet) continue;
        const recipient = target || device.id;
        if (routes.some(r => r.host === host && r.device === recipient && r.service === service)) continue;
        row(`${label} · ${name}`, "Grant", () => {
          const warning = service === "tools" ? " Tet can start and manage its work on this host."
            : service === "host" ? " This allows reading conversations and running agents." : "";
          if (window.confirm(`Grant ${label} · ${name} for ${device.web ? "all browsers signed in to this account" : device.name}?${warning}`)) {
            run(() => sync.grant(recipient, { host, service, device: target }));
          }
        });
      }
    }
    if (!device.here) {
      const remove = button("Remove device", () => {
        if (window.confirm(`Remove ${device.name} and the operators it approved? Downloaded data stays on the device.` +
          (device.shared ? " This also revokes its direct invitation to this host." : ""))) {
          run(() => sync.remove(device.id));
        }
      });
      remove.disabled = !device.canRemove;
      panel.append(remove);
      if (!device.canRemove) panel.append(element("p", "Keep a working manager and a sidebar reader. Remove readers from a manager with sidebar access."));
    }
    return panel;
  }

  let devicesKey;
  function renderDevices() {
    const devices = signedIn() ? sync.devices : [];
    const key = JSON.stringify([devices, sync.services, sync.sharing, sync.canApprove,
      devices.map(d => Object.keys(collections).map(name => sync.access(name, d.id)))]);
    if (key === devicesKey) return;
    devicesKey = key;
    const list = get("devices");
    const open = new Set(Array.from(list.querySelectorAll("details[open]"), node => node.dataset.id));
    list.replaceChildren();
    for (const device of devices) {
      const row = element("li");
      const details = [];
      if (device.here) details.push("This computer");
      if (device.web) details.push("Web access · All browsers signed in to this account");
      if (device.operator) {
        details.push(device.services?.length ? device.services.map(s => s === "tools" ? "Tools" : serviceNames[s]).join(", ") : "Direct invitations");
        if (device.services?.length) details.push(device.online ? "Online" : "Offline");
      }
      if (device.manager) details.push("Manage devices");
      if (device.sidebar) details.push("Share sidebar");
      if (device.shared) details.push("Direct access to this host");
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

  function clearKey() {
    get("issued").hidden = true;
    get("create").hidden = false;
    message("newKey", "");
  }
  function renderSync() {
    const active = signedIn();
    const allowed = active && sync.canShare && (sync.sidebar || sync.canApprove);
    get("syncSettings").hidden = !active;
    message("syncHint", !active ? "Sign in and get approval in Devices to start sharing."
      : !sync.canShare ? "Sharing is unavailable until your assigned hosts and Tet home are verified in Hosts and you restart with Connect."
      : !allowed ? "This computer doesn’t have sidebar access."
      : sync.pendingSidebar ? "Access granted. Review open tabs before merging your sidebar."
      : sync.sharing ? "Pausing the sidebar also pauses bookmarks and history."
      : "Turn on Share sidebar before choosing any additional data.");
    get("sidebar").disabled = !allowed;
    get("sidebar").checked = sync.sharing;
    const unavailable = [];
    for (const [name, label] of Object.entries(collections)) {
      const { enabled, granted, canGrant } = sync.access(name);
      get(name).checked = sync.sharing && enabled;
      get(name).disabled = !allowed || !sync.sharing || !(granted || canGrant);
      if (sync.sharing && !granted && !canGrant) unavailable.push(label);
    }
    message("grantHint", unavailable.length ? `Ask a manager for access to ${unavailable.join(" and ")} in Devices → Manage access.` : "");
    const missing = sync.recoveryMissing.map(name => collections[name]);
    message("missing", missing.length ? `Recovery didn’t include ${missing.join(" and ")}. Ask another manager for access.` : "");
    get("recovery").hidden = !allowed || !sync.canApprove || !sync.sharing;
    const renew = sync.renewRecovery.map(name => collections[name]);
    get("renew").hidden = !renew.length;
    message("renew", renew.length ? `Create a new recovery key to include ${renew.join(" and ")} after the encryption keys changed.` : "");
    if (get("recovery").hidden) clearKey();
  }
  for (const name of ["sidebar", ...Object.keys(collections)]) {
    get(name).addEventListener("change", () => {
      const enabled = get(name).checked;
      const label = name === "sidebar" ? "Share sidebar" : collections[name];
      if (enabled && !window.confirm(`Turn on ${label}? ${get(name + "Warning").textContent}`)) return renderSync();
      run(() => {
        if (!signedIn() || !sync.canShare || pollError) return;
        if (name === "sidebar") return enabled ? sync.start(true) : sync.pause();
        if (sync.sharing) return sync.enableCollection(name, enabled);
      });
    });
  }
  get("saved").addEventListener("click", clearKey);
  get("create").addEventListener("click", () => {
    if (sync.recovery && !window.confirm("Replace your recovery key? The previous key will stop working.")) return;
    run(async () => {
      const text = await sync.createRecoveryKey();
      if (controller.signal.aborted) return;
      message("newKey", text);
      get("create").hidden = true;
      get("issued").hidden = false;
      get("issued").scrollIntoView({ block: "nearest" });
    }, "Creating recovery key…");
  });

  let checkFailed = false;
  function renderAssignments() {
    get("assignments").hidden = !Hosts.canSwitch;
    if (!Hosts.canSwitch) return;
    const switching = Hosts.switching();
    const managed = !Hosts.usingConnect;
    const verified = signedIn() && !checkFailed && sync.checkedHosts;
    get("undo").hidden = !switching;
    get("previous").hidden = switching || managed;
    get("check").hidden = switching || !managed;
    get("check").disabled = !signedIn();
    get("switch").hidden = switching || !managed || !verified;
    get("switch").disabled = !!pollError || sync.status !== "ready";
    message("assignmentHint", switching
      ? `Restart Nostreka to use ${managed ? "Connect" : "your previous assignments"}.`
      : !managed ? "Using Connect. To switch back, keep your previous assignments and credentials in place."
      : !signedIn() ? "Sign in and get approval in Devices before checking access."
      : verified ? "Verified against your current assignments. Restart manually after switching."
      : "Link every assigned host and Tet home first. The check compares environments and identities without changing your assignments.");
    const list = get("verified");
    list.replaceChildren();
    if (verified && managed) {
      for (const host of verified) list.append(element("li", "Verified host · " + host.name));
      if (sync.checkedHome) list.append(element("li", "Verified Tet home"));
    }
  }
  get("check").addEventListener("click", () => run(async () => {
    checkFailed = true;
    await sync.checkAccess();
    checkFailed = false;
  }, "Checking hosts, people and Tet home…",
  "Couldn’t verify access. Check that every assigned host and Tet home is online and matches the original account."));
  get("switch").addEventListener("click", () => run(() => {
    if (signedIn() && !checkFailed && sync.checkedHosts && sync.status === "ready" && !pollError) return sync.switchAfterRestart(true);
  }, "Verifying access before switching…", "Access changed or a host is offline. Check Connect access again."));
  get("previous").addEventListener("click", () => run(() => sync.switchAfterRestart(false)));
  get("undo").addEventListener("click", () => run(() => sync.switchAfterRestart(Hosts.usingConnect)));

  const pl = /^pl\b|-PL$/i.test(navigator.language);
  const t = (english, polish) => pl ? polish : english;
  if (pl) {
    document.documentElement.setAttribute("title", "Połączone komputery");
    document.querySelector("h1").textContent = "Połączone komputery";
    document.querySelector("nav").setAttribute("aria-label", "Ustawienia połączeń");
    document.querySelector('[aria-controls="computers"]').textContent = "Urządzenia";
    document.querySelector('[aria-controls="sync"]').textContent = "Synchronizacja";
    document.querySelector('[aria-controls="hosts"]').textContent = "Komputery";
    get("local").querySelector("h2").textContent = "Ten komputer";
    get("assignments").querySelector("h2").textContent = "Przypisane komputery";
    get("destinations").querySelector("h2").textContent = "Komputery do rozmów";
    get("destinations").querySelector("p").textContent =
      "Wybierz komputer dla nowych wątków. Dotychczasowe pozostaną na swoich komputerach.";
    message("install", "Zainstaluj Nostreka AI");
    message("enableLocal", "Używaj tego komputera do rozmów");
    message("newHost", "Dodaj komputer ręcznie");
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
    const pair = signedIn() && sync.localPair;
    get("install").hidden = Hosts.localAvailable;
    get("enableLocal").hidden = !Hosts.localAvailable || enabled;
    get("linkHost").hidden = !enabled || !ready || !signedIn() || !sync.canApprove || !!pair;
    get("localPair").hidden = !pair;
    message("localPhrase", pair?.phrase || "");
    if (!get("localName").value && sync.name && get("localName") !== document.activeElement) {
      get("localName").value = sync.name;
    }
    message("localHint", !Hosts.localAvailable ? (Hosts.canInstallLocalHost
      ? t("Choose the Nostreka AI archive that came with this browser release.", "Wybierz archiwum Nostreka AI dołączone do tej wersji przeglądarki.")
      : t("Open the installation instructions, then return here.", "Otwórz instrukcję instalacji i wróć tutaj."))
      : !enabled ? t("Enable Nostreka AI to run conversations and agents here.", "Włącz Nostreka AI, żeby prowadzić tu rozmowy i uruchamiać agentów.")
      : !ready ? t("Waiting for the local host. Check its status below.", "Czekam na połączenie. Sprawdź stan poniżej.")
      : !signedIn() ? t("Sign in under Devices to link this host with Connect.", "Aby połączyć ten komputer z Connect, zaloguj się w zakładce Urządzenia.")
      : !sync.canApprove ? t("Link this host from a profile that can manage devices.", "Połącz ten komputer z profilu, który może zarządzać urządzeniami.")
      : pair ? "" : t("Link your local host to Connect, then grant access in Devices.", "Połącz ten komputer z Connect i przyznaj dostęp w zakładce Urządzenia."));
  }
  async function refreshLocal() {
    await Hosts.refreshLocalHost();
    if (!controller.signal.aborted) renderLocalHost();
  }
  get("install").addEventListener("click", () => {
    if (!Hosts.canInstallLocalHost) return openTab("install");
    run(async () => {
      try {
        await Hosts.installLocalHost(window);
      } catch (e) {
        // Only the installer’s local, user-facing diagnostics belong here.
        error = /^(Choose the Nostreka AI archive|To install Apple’s Command Line Tools|To run conversations on this computer, install Python)/.test(e.message)
          ? e.message : "Couldn’t install Nostreka AI on this computer.";
      }
    }, "Installing Nostreka AI…");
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
      ? sync.services.filter(r => r.device === sync.identity.id && r.service === "tet" && !r.pending) : [];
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
      const row = element("li");
      const block = element("div");
      const label = element("label");
      const radio = element("input");
      radio.type = "radio";
      radio.name = "defaultHost";
      radio.checked = owner === Hosts.defaultHost();
      radio.addEventListener("change", () => Hosts.selectHost(owner));
      label.append(radio, element("bdi", owner.name));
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
    renderRequests();
    renderDevices();
    renderSync();
    renderAssignments();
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
    if (panel !== "sync") clearKey();
    if (panel === "hosts") refreshLocal();
    get("panels").scrollTop = 0;
    update();
  }
  for (const tab of document.querySelectorAll("nav button")) {
    tab.addEventListener("click", () => show(tab.getAttribute("aria-controls")));
  }
  Services.obs.addObserver(refreshHosts, Hosts.hostsTopic);
  Services.obs.addObserver(update, statusTopic);
  function resumePolling() {
    clearTimeout(timer);
    if (!document.hidden) poll();
  }
  document.addEventListener("visibilitychange", resumePolling);
  window.addEventListener("online", resumePolling);
  window.addEventListener("unload", () => {
    size.disconnect();
    clearTimeout(timer);
    checkController?.abort();
    controller.abort();
    Services.obs.removeObserver(refreshHosts, Hosts.hostsTopic);
    Services.obs.removeObserver(update, statusTopic);
  }, { once: true });
  pairing(false);
  renderServers();
  show(window.arguments[0].hosts ? "hosts" : "computers");
  if (window.arguments[0].providers && !providers.hidden) {
    providers.open = true;
    get("providerTitle").focus();
  }
  poll();
}, { once: true });

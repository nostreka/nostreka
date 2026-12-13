// SPDX-License-Identifier: MPL-2.0
"use strict";

const Hosts = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
const { sync, statusTopic } = ChromeUtils.importESModule(
  "resource:///modules/NostrekaSync.sys.mjs"
);

window.addEventListener(
  "DOMContentLoaded",
  () => {
    const get = (id) => document.getElementById(id);
    const controller = new AbortController();
    // SubDialog's scrollHeight never shrinks after a tall setup step.
    let height;
    const size = new ResizeObserver(([entry]) => {
      const next = Math.ceil(entry.contentRect.height);
      if (height && next !== height) window.resizeBy(0, next - height);
      height = next;
    });
    size.observe(document.querySelector("main"));
    const messages = {
      connecting: "Connecting…",
      ready: "Connected.",
      offline: "Can’t reach Connect. We’ll retry automatically.",
      locked: "Couldn’t unlock Connect for this profile. Reopen the browser and try again.",
      denied: "Access was removed. Disconnect before signing in again.",
      full: "The sidebar is too large for this Connect server.",
      off: "",
    };
    let step = "sign-in";
    let request;
    let devicesKey;
    let requestsKey;
    let busy = false;
    let error = "";
    let pollError = "";
    let timer;
    let polling;
    let checkController;

    function message(id, value, isError = false) {
      const node = get(id);
      node.classList.toggle("error", isError);
      if (node.textContent !== value) node.textContent = value;
    }
    function renderDevices() {
      const devices = sync.devices;
      const key = JSON.stringify(devices);
      if (devicesKey === key) return;
      devicesKey = key;
      const list = get("devices");
      list.replaceChildren();
      for (const device of devices) {
        const row = element("li");
        const label = element("div");
        const details = [];
        if (device.here) details.push("This computer");
        if (device.operator) details.push("Server");
        if (device.webOrigin) details.push(device.webOrigin);
        if (device.sidebar) details.push("Shared sidebar");
        if (device.shared) details.push("Access to this host");
        label.append(element("bdi", device.name));
        if (details.length) label.append(element("p", details.join(" · ")));
        row.append(label);
        if (!device.here && device.canRemove) {
          const remove = element("button", "Remove");
          remove.type = "button";
          remove.setAttribute("aria-label", "Remove " + device.name);
          remove.addEventListener("click", () => {
            if (
              window.confirm(
                "Remove " +
                  device.name +
                  " from Connect? Downloaded data stays on it." +
                  (device.shared ? " This also revokes access to this host." : "")
              )
            ) {
              run(remove, () => sync.remove(device.id));
            }
          });
          row.append(remove);
        }
        list.append(row);
      }
    }

    function resetApproval() {
      get("matches").checked = false;
      get("shareSidebar").checked = false;
      get("shareHost").checked = false;
      get("shareOrigin").value = "";
      message("approveStatus", "");
    }
    function renderRequests() {
      const pending = sync.connected && sync.canApprove ? sync.pending : [];
      const select = get("request");
      const next = pending.find((item) => item.id === select.value) || pending[0];
      const key = JSON.stringify(pending);
      if (key !== requestsKey) {
        requestsKey = key;
        select.replaceChildren();
        for (const [index, item] of pending.entries()) {
          const label = pending.length > 1 ? `${index + 1}. ${item.name}` : item.name;
          const option = element("option", label);
          option.value = item.id;
          select.append(option);
        }
        if (next) select.value = next.id;
      }
      get("add").hidden = !next;
      // A checked phrase and the grants belong to exactly one request.
      if (
        next?.id !== request?.id ||
        next?.phrase !== request?.phrase ||
        next?.name !== request?.name ||
        next?.webOrigin !== request?.webOrigin ||
        next?.operator !== request?.operator
      ) {
        resetApproval();
        request = next && { ...next };
        message("matchPhrase", next?.phrase || "");
      }
      if (!next) return;
      const operator = !!next.operator;
      const host = !operator && Hosts.host.enabled && Hosts.host.ready;
      get("operatorWarning").hidden = !operator;
      get("webOrigin").hidden = !operator || !next.webOrigin;
      message("webOrigin", next.webOrigin ? "Web address in Connect · " + next.webOrigin : "");
      get("includeHost").hidden = operator || !Hosts.host.enabled;
      get("shareHost").disabled = !host;
      if (!host) get("shareHost").checked = false;
      get("includeSidebar").hidden = operator || !sync.sidebar;
      if (operator || !sync.sidebar) get("shareSidebar").checked = false;
      get("unavailable").hidden = operator || sync.sidebar || host;
      get("hostOffer").hidden = !get("shareHost").checked;
      const chosen = operator || get("shareSidebar").checked || get("shareHost").checked;
      get("approve").disabled = busy || !next.phrase || !get("matches").checked || !chosen;
    }

    function update() {
      const joining = !sync.connected && sync.signIn;
      get("setup").hidden = !!joining || sync.connected;
      get("joining").hidden = !joining;
      get("linked").hidden = !sync.connected;
      get("next").disabled = busy || sync.status === "locked";
      if (!joining) {
        step = "sign-in";
        get("startSidebar").checked = false;
      }
      get("signIn").hidden = get("openSignIn").hidden = step !== "sign-in";
      get("first").hidden = get("start").hidden = step !== "first";
      get("pending").hidden = step !== "pending";
      message("phrase", step === "pending" ? joining.phrase : "");
      message("pendingId", step === "pending" ? joining.id : "");
      if (sync.connected) {
        message("address", sync.origin);
        get("identity").hidden = !sync.canApprove;
        message("ownPhrase", sync.identity?.phrase || "");
        message("ownId", sync.identity?.id || "");
        renderDevices();
        get("enableSidebar").hidden = !sync.canApprove || sync.sidebar;
        get("disconnect").disabled = !sync.canDisconnect;
        message(
          "revocations",
          sync.pendingRevocations
            ? `Pending host revocations (${sync.pendingRevocations}). We’ll retry when the host is online.`
            : ""
        );
      }
      renderRequests();
      const warning =
        error ||
        pollError ||
        (sync.pairingError
          ? "The host didn’t connect. Check its address and access in Connect."
          : "");
      const status =
        sync.status === "ready" && sync.sidebar ? "Sidebar up to date." : messages[sync.status];
      message("status", warning || status, !!warning);
    }

    async function refresh() {
      try {
        if (sync.connected) {
          await sync.refresh();
        } else {
          checkController = new AbortController();
          const result = await sync.check(checkController.signal);
          if (!checkController.signal.aborted) step = result.status;
        }
        pollError = "";
      } catch (e) {
        if (checkController?.signal.aborted) return;
        pollError =
          e.status === 410
            ? "This request expired. Start again."
            : "Couldn’t check Connect. Retrying…";
      } finally {
        checkController = null;
      }
    }
    // Let a refresh finish before applying a decision to its request.
    async function poll() {
      if (controller.signal.aborted || busy || polling) return;
      if (!sync.connected && !sync.signIn) return;
      polling = refresh();
      await polling;
      polling = null;
      if (!controller.signal.aborted && !busy) {
        update();
        timer = setTimeout(poll, 2000);
      }
    }
    async function run(button, action) {
      if (busy) return;
      clearTimeout(timer);
      busy = true;
      button.disabled = true;
      error = pollError = "";
      try {
        if (polling) await polling;
        if (!controller.signal.aborted) await action();
      } catch (e) {
        error = {
          400: "Check the address and try again.",
          401: "Sign in again to continue.",
          403: "Connect denied access.",
          409: "This request changed. Check the connection and try again.",
          410: "This request expired. Start again.",
          413: messages.full,
        }[e.status] || "Couldn’t reach Connect. Check the address and try again.";
      } finally {
        busy = false;
        if (!controller.signal.aborted) {
          button.disabled = false;
          update();
          poll();
        }
      }
    }

    get("name").value = Services.appinfo.OS === "Darwin" ? "Mac" : "Linux";
    get("server").value = Services.prefs.getStringPref("nostreka.connect.origin", "");
    get("next").addEventListener("click", () => {
      const server = get("server").value.trim();
      const name = get("name").value.trim();
      if (!name || !server) {
        return message("status", "Enter a computer name and server address.", true);
      }
      run(get("next"), async () => {
        await sync.begin(server, name, controller.signal);
        if (controller.signal.aborted) return;
        update();
        get("openSignIn").focus();
      });
    });
    get("openSignIn").addEventListener("click", async () => {
      if (busy || step !== "sign-in") return;
      error = "";
      try {
        await sync.openSignIn(window);
      } catch {
        if (controller.signal.aborted) return;
        error = "Couldn’t open sign-in. Please try again.";
        update();
      }
    });
    get("cancelJoin").addEventListener("click", () => {
      if (busy) return;
      checkController?.abort();
      run(get("cancelJoin"), () => {
        if (!sync.connected) return sync.cancel();
      });
    });
    get("start").addEventListener("click", () => {
      const sidebar = get("startSidebar").checked;
      run(get("start"), () => {
        if (step === "first" && sync.signIn) return sync.start(sidebar);
      });
    });

    get("request").addEventListener("change", renderRequests);
    for (const id of ["matches", "shareSidebar", "shareHost"]) {
      get(id).addEventListener("change", () => {
        message("approveStatus", "");
        renderRequests();
      });
    }
    get("approve").addEventListener("click", () => {
      const selected = request;
      const sidebar = get("shareSidebar").checked;
      const share = get("shareHost").checked;
      const address = share ? get("shareOrigin").value.trim() : "";
      if (share) {
        const url = URL.parse(address);
        if (
          url?.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.pathname !== "/" ||
          url.search ||
          url.hash
        ) {
          message("approveStatus", "Enter this host’s HTTPS address.", true);
          get("shareOrigin").focus();
          return;
        }
      }
      run(get("approve"), async () => {
        renderRequests();
        if (
          !selected?.phrase ||
          selected !== request ||
          !get("matches").checked ||
          (!selected.operator && !sidebar && !share) ||
          sidebar !== get("shareSidebar").checked ||
          share !== get("shareHost").checked ||
          (share && address !== get("shareOrigin").value.trim())
        ) {
          return;
        }
        message("approveStatus", "Approving…");
        try {
          await sync.approve(selected.id, { sidebar, address, trustOperator: !!selected.operator });
          if (selected === request) resetApproval();
        } catch {
          if (selected !== request) return;
          message(
            "approveStatus",
            share
              ? "Couldn’t approve. Check this host’s address and connection."
              : "Couldn’t approve. Check the request and try again.",
            true
          );
        }
      });
    });
    get("enableSidebar").addEventListener("click", () => {
      if (!busy && window.confirm("Share this sidebar? Your Spaces, tabs and Essentials will sync with computers you approve for sidebar access. Closing a shared tab closes it on all of them.")) {
        run(get("enableSidebar"), () => sync.start(true));
      }
    });
    get("disconnect").addEventListener("click", () => {
      if (window.confirm("Disconnect this computer from Connect? Your local tabs will stay here.")) {
        run(get("disconnect"), () => sync.disconnect());
      }
    });
    function showHosts(active) {
      get("computers").hidden = active;
      get("hosts").hidden = !active;
      get("connectTab").setAttribute("aria-pressed", String(!active));
      get("hostsTab").setAttribute("aria-pressed", String(active));
      if (active) refreshHosts();
    }
    function element(tag, value) {
      const item = document.createElementNS("http://www.w3.org/1999/xhtml", tag);
      if (value) item.textContent = value;
      return item;
    }

    function refreshHosts() {
      renderRequests();
      get("enableLocal").hidden = !Hosts.localAvailable || Hosts.host.enabled || !get("pairHost").hidden;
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
        label.append(radio, owner.name);
        const description =
          owner.setup || (owner.denied ? (Hosts.managed || owner.account ? "Access denied" : "Pair again") : owner.ready ? "Online" : "Offline");
        block.append(
          label,
          element("p", description + (owner !== Hosts.host ? " · " + owner.origin : ""))
        );
        if (owner !== Hosts.host && owner.ready && radio.checked && owner.projects.size > 1) {
          const pick = element("select");
          pick.setAttribute("aria-label", "Project for new conversations");
          const current = Hosts.projectFor(owner);
          if (!current) pick.append(element("option", "Choose a project…"));
          for (const p of owner.projects.values()) {
            if (p.archivedAt) continue;
            const option = element("option", p.title);
            option.value = p.id;
            option.selected = p.id === current?.id;
            pick.append(option);
          }
          pick.addEventListener("change", () => Hosts.selectHost(owner, pick.value));
          block.append(pick);
        }
        row.append(block);
        if (owner.setup) {
          const retry = element("button", "Check again");
          retry.type = "button";
          retry.addEventListener("click", () => Hosts.connect(owner));
          row.append(retry);
        }
        if (!Hosts.managed && owner !== Hosts.host) {
          const button = element("button", "Forget");
          button.type = "button";
          button.addEventListener("click", async () => {
            if (
              window.confirm(
                "Forget " +
                  owner.name +
                  " on this computer? Its conversations and running agents stay on that host."
              )
            ) {
              try {
                await Hosts.removeHost(owner);
              } catch {
                get("hostStatus").textContent = "Couldn’t remove the saved host.";
              }
            }
          });
          row.append(button);
        }
        list.append(row);
      }
    }

    function pairing(visible) {
      get("pairHost").hidden = !visible;
      get("newHost").hidden = visible;
      get("servers").hidden = visible;
      refreshHosts();
      get("hostStatus").textContent = "";
      get("credential").value = "";
      if (visible) get("endpoint").focus();
    }

    get("connectTab").addEventListener("click", () => showHosts(false));
    get("hostsTab").addEventListener("click", () => showHosts(true));
    get("enableLocal").addEventListener("click", () => Hosts.enableLocalHost());
    get("newHost").hidden = Hosts.managed;
    get("newHost").addEventListener("click", () => pairing(true));
    get("cancelHost").addEventListener("click", () => pairing(false));
    get("pairNow").addEventListener("click", async () => {
      const status = get("hostStatus");
      const key = get("credential").value.trim();
      if (!key || !get("endpoint").value.trim()) {
        status.textContent = "Enter the HTTPS address and pairing key.";
        return;
      }
      get("pairNow").disabled = true;
      get("cancelHost").disabled = true;
      status.textContent = "Checking host…";
      try {
        await Hosts.addHost(get("endpoint").value, get("hostName").value, key);
        pairing(false);
        get("endpoint").value = "";
        get("hostName").value = "";
        refreshHosts();
      } catch (error) {
        status.textContent =
          error.status === 401 || error.status === 403
            ? "The host declined this key. Request a new one."
            : "Couldn’t connect. Check the HTTPS address, key and host permissions.";
      } finally {
        get("pairNow").disabled = false;
        get("cancelHost").disabled = false;
      }
    });
    get("credential").addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        get("pairNow").click();
      }
    });
    Services.obs.addObserver(refreshHosts, Hosts.hostsTopic);
    refreshHosts();
    showHosts(window.arguments?.[0]?.hosts === true);
    Services.obs.addObserver(update, statusTopic);
    window.addEventListener(
      "unload",
      () => {
        size.disconnect();
        clearTimeout(timer);
        checkController?.abort();
        controller.abort();
        Services.obs.removeObserver(refreshHosts, Hosts.hostsTopic);
        Services.obs.removeObserver(update, statusTopic);
      },
      { once: true }
    );
    update();
    poll();
  },
  { once: true }
);

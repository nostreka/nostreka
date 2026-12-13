// SPDX-License-Identifier: MPL-2.0
"use strict";

const Hosts = ChromeUtils.importESModule("resource:///modules/NostrekaHost.sys.mjs");
const { sync, statusTopic } = ChromeUtils.importESModule(
  "resource:///modules/NostrekaSync.sys.mjs"
);
const { pairingCode } = ChromeUtils.importESModule("resource:///modules/NostrekaConnect.sys.mjs");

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
      connecting: "Loading the shared sidebar…",
      ready: "Sidebar up to date.",
      offline: "Can’t sync right now. Changes will sync when the connection returns.",
      locked: "Couldn’t unlock Connect for this profile. Reopen the browser and try again.",
      denied: "Access has been removed. Disconnect to pair this computer again.",
      full: "The sidebar is too large for this Connect server.",
      off: "",
    };
    function show(message, error = false) {
      get("status").classList.toggle("error", error);
      get("status").textContent = message;
    }
    function page(id) {
      for (const section of ["setup", "pending", "linked"]) get(section).hidden = section !== id;
      if (id !== "pending") get("code").textContent = "";
      get("key").value = "";
    }
    function update() {
      page(sync.connected ? "linked" : "setup");
      get("address").textContent = sync.origin || "";
      const devices = sync.devices;
      const list = get("devices");
      list.replaceChildren();
      for (const device of devices) {
        const row = document.createElementNS("http://www.w3.org/1999/xhtml", "li");
        const label = document.createElementNS(row.namespaceURI, "span");
        label.textContent = device.name;
        row.append(label);
        if (device.here) {
          row.append("This computer");
        } else {
          const remove = document.createElementNS(row.namespaceURI, "button");
          remove.textContent = "Remove";
          remove.addEventListener("click", () => {
            if (
              window.confirm(
                "Remove " +
                  device.name +
                  " from sidebar sync? It keeps its local tabs." +
                  (device.shared ? " This also revokes its access to agents on this host." : "")
              )
            ) {
              run(remove, () => sync.remove(device.id));
            }
          });
          row.append(remove);
        }
        list.append(row);
      }
      get("add").hidden = sync.status === "denied";
      get("disconnect").hidden = devices.length < 2 && sync.status !== "denied";
      get("next").disabled = sync.status === "locked";
      show(
        sync.pairingError
          ? "Sidebar paired. The host didn’t connect. Check its address and add it under Conversation hosts with a new key."
          : messages[sync.status],
        sync.pairingError
      );
    }
    async function run(button, action) {
      button.disabled = true;
      try {
        await action();
      } catch (error) {
        if (controller.signal.aborted) return;
        if (!sync.connected) page("setup");
        const message = {
          400: "Check the code or setup key and try again.",
          401: "The server didn’t accept this key.",
          409: "This setup key or pairing code has already been used.",
          413: messages.full,
        }[error.status];
        show(message || "Couldn’t connect. Check the server address and try again.", true);
      } finally {
        button.disabled = false;
      }
    }
    get("name").value = Services.appinfo.OS === "Darwin" ? "Mac" : "Linux";
    get("create").addEventListener("change", () => {
      const first = get("create").checked;
      get("bootstrap").hidden = !first;
      get("next").textContent = first ? "Start syncing" : "Get pairing code";
      show("");
    });
    get("next").addEventListener("click", () =>
      run(get("next"), async () => {
        const server = get("server").value.trim();
        const name = get("name").value.trim();
        if (!name || !server) return show("Enter a computer name and server address.", true);
        if (get("create").checked) {
          const setup = get("key").value.trim();
          if (!setup) return show("Enter the server’s setup key.", true);
          show("Connecting…");
          await sync.start(server, setup, name);
        } else {
          const code = pairingCode();
          page("pending");
          get("code").textContent = code;
          show("Waiting for approval…");
          await sync.join(server, code, name, controller.signal);
        }
      })
    );
    get("approve").addEventListener("click", () =>
      run(get("approve"), async () => {
        const code = get("pair").value;
        if (code.replace(/[-\s]/g, "").length !== 24)
          return show("Enter all four groups of the code.", true);
        const share = get("shareHost").checked;
        const address = get("shareOrigin").value.trim();
        if (share && !address) return show("Enter this host’s HTTPS address.", true);
        show(share ? "Checking this host…" : "Approving…");
        await sync.invite(code, share ? address : undefined);
        get("shareHost").checked = false;
        get("hostOffer").hidden = true;
        get("pair").value = "";
        show("Approved. Waiting for the new computer…");
      })
    );
    get("disconnect").addEventListener("click", () => {
      if (window.confirm("Stop syncing this computer? Your tabs will stay here.")) {
        run(get("disconnect"), () => sync.disconnect());
      }
    });
    function showHosts(active) {
      get("sidebar").hidden = active;
      get("hosts").hidden = !active;
      get("sidebarTab").setAttribute("aria-pressed", String(!active));
      get("hostsTab").setAttribute("aria-pressed", String(active));
      if (active) refreshHosts();
    }
    function element(tag, value) {
      const item = document.createElementNS("http://www.w3.org/1999/xhtml", tag);
      if (value) item.textContent = value;
      return item;
    }

    get("shareHost").addEventListener("change", () => {
      get("hostOffer").hidden = !get("shareHost").checked;
    });
    function refreshHosts() {
      get("includeHost").hidden = !Hosts.host.enabled;
      get("shareHost").disabled = !Hosts.host.ready;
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
          owner.setup || (owner.denied ? "Pair again" : owner.ready ? "Online" : "Offline");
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
        if (owner !== Hosts.host) {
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
      get("hostStatus").textContent = "";
      get("credential").value = "";
      if (visible) get("endpoint").focus();
    }

    get("sidebarTab").addEventListener("click", () => showHosts(false));
    get("hostsTab").addEventListener("click", () => showHosts(true));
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
        controller.abort();
        Services.obs.removeObserver(refreshHosts, Hosts.hostsTopic);
        Services.obs.removeObserver(update, statusTopic);
      },
      { once: true }
    );
    update();
  },
  { once: true }
);

// SPDX-License-Identifier: MPL-2.0
"use strict";

const { sync, statusTopic } = ChromeUtils.importESModule(
  "resource:///modules/NostrekaSync.sys.mjs"
);
const { pairingCode } = ChromeUtils.importESModule("resource:///modules/NostrekaConnect.sys.mjs");

window.addEventListener(
  "DOMContentLoaded",
  () => {
    const get = (id) => document.getElementById(id);
    const controller = new AbortController();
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
      window.resizeDialog?.();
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
                "Remove " + device.name + " from sidebar sync? It keeps its local tabs."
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
      show(messages[sync.status]);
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
        await sync.invite(code);
        get("pair").value = "";
        show("Approved. Waiting for the new computer…");
      })
    );
    get("disconnect").addEventListener("click", () => {
      if (window.confirm("Stop syncing this computer? Your tabs will stay here.")) {
        run(get("disconnect"), () => sync.disconnect());
      }
    });
    Services.obs.addObserver(update, statusTopic);
    window.addEventListener(
      "unload",
      () => {
        controller.abort();
        Services.obs.removeObserver(update, statusTopic);
      },
      { once: true }
    );
    update();
  },
  { once: true }
);

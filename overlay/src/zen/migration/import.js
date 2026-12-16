// SPDX-License-Identifier: MPL-2.0
"use strict";

const { zenProfiles, inspectProfile, importProfile } = ChromeUtils.importESModule(
  "resource:///modules/zen/NostrekaImport.sys.mjs"
);

window.addEventListener(
  "DOMContentLoaded",
  async () => {
    const get = (id) => document.getElementById(id);
    const dialog = get("import");
    const profile = get("profile");
    const browse = get("browse");
    const accept = dialog.getButton("accept");
    const categories = ["sidebar", "bookmarks", "history"];
    let plan;
    let importing = false;

    function status(text) {
      get("status").textContent = text;
      if (!window.closed) window.resizeDialog?.();
    }

    function enableImport() {
      accept.disabled = importing || !plan || !categories.some((id) => get(id).checked);
    }

    function addProfile(dir, name) {
      const option = document.createElementNS("http://www.w3.org/1999/xhtml", "option");
      option.textContent =
        name && name !== PathUtils.filename(dir)
          ? name + " · " + PathUtils.filename(dir)
          : PathUtils.filename(dir);
      option.value = dir;
      option.title = dir;
      profile.add(option);
      profile.disabled = false;
    }

    async function preview() {
      const dir = profile.value;
      plan = null;
      enableImport();
      get("zen-data").hidden = true;
      profile.title = dir;
      get("status").textContent = "Reading saved data…";
      try {
        const result = await inspectProfile(dir);
        if (profile.value !== dir || window.closed) return;
        plan = result;
        const sidebar = plan.sidebar;
        const count = plan.bookmarks?.count ?? 0;
        const pages = plan.history?.length ?? 0;
        get("layout").textContent = sidebar
          ? [
              ...(sidebar.spaces > 1 ? [sidebar.spaces + " tab sets"] : []),
              sidebar.favorites === 1 ? "1 Essential" : sidebar.favorites + " Essentials",
              sidebar.pinned + " pinned",
              sidebar.ordinary === 1 ? "1 tab" : sidebar.ordinary + " tabs",
              ...(sidebar.folders
                ? [sidebar.folders === 1 ? "1 folder" : sidebar.folders + " folders"]
                : []),
              ...(sidebar.splits
                ? [sidebar.splits === 1 ? "1 split" : sidebar.splits + " splits"]
                : []),
            ].join(" · ")
          : "No saved Zen sidebar";
        get("links").textContent = count.toLocaleString();
        get("pages").textContent = pages.toLocaleString();
        const available = {
          sidebar: sidebar?.spaces || sidebar?.favorites,
          bookmarks: count,
          history: pages,
        };
        for (const id of categories) {
          get(id).disabled = !available[id];
          get(id).checked = !!available[id];
        }
        get("zen-data").hidden = !categories.some((id) => available[id]);
        status(
          plan.warnings.join(" ") ||
            (get("zen-data").hidden
              ? "No saved data found. Choose the folder containing zen-sessions.jsonlz4 or places.sqlite."
              : "")
        );
        enableImport();
      } catch {
        if (profile.value === dir) status("Cannot read this folder. Choose a different profile.");
      }
    }

    get("zen-data").addEventListener("change", enableImport);
    profile.addEventListener("change", preview);
    browse.addEventListener("click", async () => {
      const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
      picker.init(window.browsingContext, "Choose a Zen profile", Ci.nsIFilePicker.modeGetFolder);
      if ((await new Promise((resolve) => picker.open(resolve))) !== Ci.nsIFilePicker.returnOK)
        return;
      const dir = picker.file.path;
      if (!Array.from(profile.options).some((option) => option.value === dir)) addProfile(dir);
      profile.value = dir;
      await preview();
    });
    document.addEventListener("dialogcancel", (event) => {
      if (importing) event.preventDefault();
    });
    document.addEventListener("dialogaccept", async (event) => {
      event.preventDefault();
      if (accept.disabled || !plan) return;
      importing = true;
      const chosen = Object.fromEntries(categories.map((id) => [id, get(id).checked]));
      for (const control of document.querySelectorAll("main input, main select, main button"))
        control.disabled = true;
      accept.disabled = dialog.getButton("cancel").disabled = true;
      status("Importing…");
      try {
        await importProfile(plan, chosen);
        window.close();
      } catch {
        importing = false;
        status("Import stopped. Check the items already added before trying again.");
        dialog.getButton("cancel").disabled = false;
        dialog.getButton("cancel").label = "Close";
      }
    });

    for (const { dir, name } of await zenProfiles()) {
      addProfile(dir, name);
    }
    if (profile.options.length) {
      await preview();
    } else {
      status("Choose the folder containing zen-sessions.jsonlz4 or places.sqlite.");
      browse.focus();
    }
  },
  { once: true }
);

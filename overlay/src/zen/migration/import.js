// SPDX-License-Identifier: MPL-2.0
"use strict";

const { savedProfiles, otherBrowsers, openBrowserImport, inspectProfile, importProfile } = ChromeUtils.importESModule(
  "resource:///modules/zen/NostrekaImport.sys.mjs"
);

const { locale, polish: pl, t } = ChromeUtils.importESModule("resource:///modules/NostrekaLanguage.sys.mjs");
const count = (number, one, few, many) => {
  const form = new Intl.PluralRules(pl ? "pl" : "en").select(number);
  return number + " " + (form === "one" ? one : form === "few" ? few : many);
};
const warnings = {
  locked: t("This sidebar contains locked Zen Spaces and cannot be imported.",
    "Ten pasek boczny zawiera zablokowane Spaces Zena i nie można go zaimportować."),
  containers: t("Container tabs will use new, separate containers in this profile.",
    "Karty z kontenerów trafią do nowych, osobnych kontenerów w tym profilu."),
  sidebar: t("The saved Zen sidebar could not be read.", "Nie udało się odczytać zapisanego paska bocznego Zena."),
  places: t("Close that browser and choose the profile again to read bookmarks and history.",
    "Zamknij tamtą przeglądarkę i wybierz profil ponownie, żeby odczytać zakładki i historię."),
};
// An option holds either a profile folder or the key of a browser that Firefox's import reads.
const other = "browser:";

window.addEventListener(
  "DOMContentLoaded",
  async () => {
    const get = (id) => document.getElementById(id);
    const dialog = get("import");
    const profile = get("profile");
    const browse = get("browse");
    const accept = dialog.getButton("accept");
    if (pl) {
      document.documentElement.setAttribute("title", "Importuj dane przeglądarki");
      for (const node of document.querySelectorAll("[data-pl]")) node.textContent = node.dataset.pl;
      dialog.getButton("cancel").label = "Anuluj";
    }
    const importLabel = t("Import", "Importuj");
    const external = () => profile.value.startsWith(other);
    const categories = ["sidebar", "bookmarks", "history"];
    let plan;
    let importing = false;

    function status(text) {
      get("status").textContent = text;
      if (!window.closed) window.resizeDialog?.();
    }

    function enableImport() {
      accept.label = external() ? t("Continue", "Dalej") : importLabel;
      accept.disabled = external() ? false : importing || !plan || !categories.some((id) => get(id).checked);
    }

    function addOption(value, text) {
      const option = document.createElementNS("http://www.w3.org/1999/xhtml", "option");
      option.textContent = text;
      option.value = value;
      profile.add(option);
      profile.disabled = false;
      return option;
    }

    function addProfile(dir, name, browser) {
      const folder = PathUtils.filename(dir);
      addOption(dir, [browser, name, folder].filter((part, i, all) => part && all.indexOf(part) === i).join(" · ")).title = dir;
    }

    async function preview() {
      const dir = profile.value;
      plan = null;
      enableImport();
      get("zen-data").hidden = true;
      profile.title = external() ? "" : dir;
      get("note").hidden = external();
      if (external()) return status(t("Next you choose what to bring over.", "W następnym kroku wybierzesz, co przenieść."));
      get("status").textContent = t("Reading saved data…", "Odczytuję zapisane dane…");
      try {
        const result = await inspectProfile(dir);
        if (profile.value !== dir || window.closed) return;
        plan = result;
        const sidebar = plan.sidebar;
        const links = plan.bookmarks?.count ?? 0;
        const pages = plan.history?.length ?? 0;
        get("layout").textContent = sidebar
          ? [
              ...(sidebar.spaces > 1
                ? [count(sidebar.spaces, t("tab set", "zestaw kart"), "zestawy kart", t("tab sets", "zestawów kart"))] : []),
              count(sidebar.favorites, t("Essential", "niezbędna"), "niezbędne", t("Essentials", "niezbędnych")),
              count(sidebar.pinned, t("pinned", "przypięta"), "przypięte", t("pinned", "przypiętych")),
              count(sidebar.ordinary, t("tab", "karta"), "karty", t("tabs", "kart")),
              ...(sidebar.folders ? [count(sidebar.folders, "folder", "foldery", t("folders", "folderów"))] : []),
              ...(sidebar.splits
                ? [count(sidebar.splits, t("split", "podział"), "podziały", t("splits", "podziałów"))] : []),
            ].join(" · ")
          : "";
        get("sidebar").closest("label").hidden = !sidebar;
        get("links").textContent = links.toLocaleString(locale);
        get("pages").textContent = pages.toLocaleString(locale);
        const available = {
          sidebar: sidebar?.spaces || sidebar?.favorites,
          bookmarks: links,
          history: pages,
        };
        for (const id of categories) {
          get(id).disabled = !available[id];
          get(id).checked = !!available[id];
        }
        get("zen-data").hidden = !categories.some((id) => available[id]);
        status(
          plan.warnings.map((warning) => warnings[warning]).join(" ") ||
            (get("zen-data").hidden
              ? t("No saved data found. Choose another profile.", "Nie ma tu zapisanych danych. Wybierz inny profil.")
              : "")
        );
        enableImport();
      } catch {
        if (profile.value === dir) status(t("Cannot read this folder. Choose a different profile.",
          "Nie można odczytać tego folderu. Wybierz inny profil."));
      }
    }

    get("zen-data").addEventListener("change", enableImport);
    profile.addEventListener("change", preview);
    browse.addEventListener("click", async () => {
      const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
      picker.init(window.browsingContext, t("Choose a Zen or Firefox profile", "Wybierz profil Zena lub Firefoksa"), Ci.nsIFilePicker.modeGetFolder);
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
      if (accept.disabled) return;
      if (external()) {
        const win = window.browsingContext.topChromeWindow;
        const key = profile.value.slice(other.length);
        window.close();
        openBrowserImport(win, key);
        return;
      }
      if (!plan) return;
      importing = true;
      const chosen = Object.fromEntries(categories.map((id) => [id, get(id).checked]));
      for (const control of document.querySelectorAll("main input, main select, main button"))
        control.disabled = true;
      accept.disabled = dialog.getButton("cancel").disabled = true;
      status(t("Importing…", "Importuję…"));
      try {
        await importProfile(plan, chosen);
        window.close();
      } catch {
        importing = false;
        status(t("Import stopped. Check the items already added before trying again.",
          "Import się zatrzymał. Zanim spróbujesz ponownie, sprawdź, co już zostało dodane."));
        dialog.getButton("cancel").disabled = false;
        dialog.getButton("cancel").label = t("Close", "Zamknij");
      }
    });

    const [profiles, browsers] = await Promise.all([savedProfiles(), otherBrowsers()]);
    for (const { dir, name, browser } of profiles) addProfile(dir, name, browser);
    for (const { key, name } of browsers) addOption(other + key, name);
    if (profile.options.length) {
      await preview();
    } else {
      status(t("No other browser found. You can choose the profile folder of Zen or Firefox.",
        "Nie znaleziono innej przeglądarki. Możesz wskazać folder profilu Zena lub Firefoksa."));
      browse.focus();
    }
  },
  { once: true }
);

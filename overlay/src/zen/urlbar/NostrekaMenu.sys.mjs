// SPDX-License-Identifier: MPL-2.0
import { polish as pl } from "./NostrekaLanguage.sys.mjs";

const icon = name => "chrome://browser/skin/zen-icons/" + name + ".svg";

// Use the same subview as the hamburger, including Gecko's live DevTools list.
export function menuAction(query, win, closeBar) {
  const term = query.normalize("NFD").replace(/\p{M}/gu, "").replaceAll("ł", "l");
  if (["tools", "narzedzia", "devtools", "konsola"].includes(term)) {
    return {
      label: pl ? "Narzędzia" : "Tools", icon: icon("developer"),
      command(window) {
        closeBar(window);
        window.PanelUI.showMoreToolsPanel(window.PanelUI.menuButton);
      },
    };
  }
  if (["shortcuts", "skroty", "skroty klawiaturowe", "keyboard shortcuts"].includes(term)) {
    return { label: pl ? "Skróty klawiaturowe" : "Keyboard shortcuts", icon: icon("settings"),
      command(window) { closeBar(window); window.openPreferences("paneShortcuts"); } };
  }
  if (["fleet", "flota", "sync", "synchronizacja", "komputery", "import"].includes(term)) {
    const importing = term === "import";
    const id = importing ? "nostreka-import" : "nostreka-computers";
    const item = win.document.getElementById(id);
    if (!item) return;
    return { label: item.getAttribute("label"), icon: importing ? "chrome://browser/skin/import.svg" : "chrome://browser/skin/device-desktop.svg",
      command(window) { closeBar(window); window.document.getElementById(id)?.doCommand(); } };
  }
}

export function installMenu(win, setup) {
  const doc = win.document;
  const ui = win.PanelUI;
  const cache = doc.getElementById("appMenu-viewCache");
  if (!cache) return;
  const main = ui.mainView;
  const find = id => main.querySelector("#" + id);
  const separator = () => doc.createXULElement("toolbarseparator");
  function button(label, image, command, key) {
    const item = doc.createXULElement("toolbarbutton");
    item.className = "subviewbutton";
    item.setAttribute("label", label);
    item.style.listStyleImage = "url(" + image + ")";
    if (typeof command === "function") item.addEventListener("command", command);
    else item.setAttribute("command", command);
    if (key) item.setAttribute("key", key);
    return item;
  }
  function section(id, label, image, ...items) {
    const view = doc.createXULElement("panelview");
    view.id = id;
    view.className = "PanelUI-subView";
    const body = doc.createXULElement("vbox");
    body.className = "panel-subview-body";
    body.append(...items);
    view.append(body);
    // Keep the commands in the document like a cached Gecko view. ZoomUI
    // looks up the reset button by ID before this subview first opens.
    cache.append(view);
    const entry = button(label, icon(image), () => ui.showSubView(id, entry));
    entry.classList.add("subviewbutton-nav");
    entry.setAttribute("closemenu", "none");
    return entry;
  }

  if (setup) {
    const commands = [
      ["nostreka-computers", pl ? "Flota" : "Fleet", "chrome://browser/skin/device-desktop.svg", setup.fleet],
      ["nostreka-import", pl ? "Importuj dane przeglądarki…" : "Import browser data…", "chrome://browser/skin/import.svg", setup.import],
    ];
    const items = commands.map(([id, label, , run]) => {
      const item = doc.createXULElement("menuitem");
      item.id = id;
      item.setAttribute("label", id === "nostreka-computers" ? label + "…" : label);
      item.addEventListener("command", run);
      return item;
    });
    doc.getElementById("menu_openDownloads")?.after(...items);
    // Firefox's own import cannot read Firefox or Zen here. Ours opens it for the other browsers.
    doc.getElementById("menu_importFromAnotherBrowser")?.setAttribute("hidden", "true");
    find("appMenu-history-button").before(...commands.map(([, label, image, run]) => button(label, image, run)), separator());
  }

  // These lead to Firefox's own support, feedback and tab overview. The Help panel copies its items from this menu.
  for (const id of ["menu_openHelp", "feedbackPage", "helpSwitchDevice", "menu_openFirefoxView"])
    doc.getElementById(id)?.setAttribute("hidden", "true");

  // Keep the shortcuts and enabled state of the native commands.
  const print = find("appMenu-print-button2");
  const zoom = find("appMenu-zoom-controls");
  const tools = find("appMenu-more-button2");
  tools.removeAttribute("data-l10n-id");
  tools.setAttribute("label", pl ? "Narzędzia" : "Tools");
  tools.style.setProperty("list-style-image", "url(" + icon("developer") + ")", "important");
  const inspect = button(pl ? "Zbadaj stronę" : "Inspect page", icon("developer"), "key_inspector", "key_inspector");
  const page = section("nostreka-page", pl ? "Strona" : "Page", "page-portrait",
    button(pl ? "Zrób zrzut" : "Take a screenshot", icon("screenshot"),
      setup ? "nostreka-screenshot-command" : "Browser:Screenshot", "key_screenshot"),
    find("appMenu-find-button2"), print, find("appMenu-save-file-button2"), find("appMenu-translate-button"),
    separator(),
    button(pl ? "Dodaj lub edytuj zakładkę" : "Add or edit bookmark", icon("bookmark"), "Browser:AddBookmarkAs", "addBookmarkAsKb"),
    button(pl ? "Odśwież" : "Reload", icon("reload"), "Browser:Reload", "key_reload"), inspect);
  const sidebar = button("", icon("sidebar"), "cmd_zenToggleSidebar");
  main.addEventListener("ViewShowing", () => {
    const expanded = doc.documentElement.hasAttribute("zen-sidebar-expanded");
    sidebar.setAttribute("label", expanded ? (pl ? "Zwiń pasek kart" : "Collapse tab sidebar") :
      (pl ? "Rozwiń pasek kart" : "Expand tab sidebar"));
  });
  // Gecko handles fullscreen on the main view by delegated ID.
  zoom.querySelector("#appMenu-fullscreen-button2").addEventListener("command", event => ui.onCommand(event));
  const view = section("nostreka-view", pl ? "Widok" : "View", "window", sidebar,
    button(pl ? "Dostosuj pasek narzędzi…" : "Customize toolbar…", icon("settings"), "cmd_CustomizeToolbars"), zoom);
  const settings = find("appMenu-settings-button");
  settings.previousElementSibling.before(page, view, tools);

  const toolsView = win.PanelMultiView.getViewNode(doc, "appmenu-moreTools");
  const more = toolsView.querySelector(".panel-subview-body");
  const shortcuts = () => win.openPreferences("paneShortcuts");
  const keys = button(pl ? "Skróty klawiaturowe" : "Keyboard shortcuts", icon("settings"), shortcuts);
  const webConsole = button(pl ? "Konsola WWW" : "Web Console", icon("console"), "key_webconsole", "key_webconsole");
  const network = button(pl ? "Sieć" : "Network", icon("network"), "key_netmonitor", "key_netmonitor");
  for (const [view, commands] of [[doc.getElementById("nostreka-page"), [inspect]], [toolsView, [webConsole, network]]]) {
    view.addEventListener("ViewShowing", () => {
      for (const item of commands) item.hidden = !doc.getElementById(item.getAttribute("key"));
    });
  }
  more.prepend(more.querySelector("#appmenu-developer-tools"), more.querySelector("#appmenu-developer-tools-view"),
    webConsole, network,
    button(pl ? "Informacje o stronie" : "Page info", icon("info"), "View:PageInfo", "key_viewInfo"),
    more.querySelector("toolbarseparator"));
  more.querySelector("#appmenu-moreTools-button").after(keys);
  // Gecko rebuilds Help every time, before ViewShowing bubbles up to the panel.
  ui.panel.addEventListener("ViewShowing", ({ target }) => {
    if (target.id === "PanelUI-helpView")
      target.querySelector("#PanelUI-helpItems").prepend(button(keys.getAttribute("label"), icon("settings"), shortcuts), separator());
  });
}

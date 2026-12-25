// SPDX-License-Identifier: MPL-2.0

import { BrowserUtils } from "resource://gre/modules/BrowserUtils.sys.mjs";
import { spaceLabel } from "./NostrekaIntegration.sys.mjs";
import { polish as pl, t } from "./NostrekaLanguage.sys.mjs";
import { shortcutTooltip } from "./NostrekaShortcuts.sys.mjs";
import { ScreenshotsUtils } from "moz-src:///browser/components/screenshots/ScreenshotsUtils.sys.mjs";

export function installScreenshots(win, targetsFor) {
  const doc = win.document;
  const mac = win.AppConstants.platform === "macosx";
  const label = pl ? "Zrób zrzut" : "Take a screenshot";
  const retry = pl ? "Zaznacz ponownie" : "Select again";
  const closeLabel = pl ? "Zamknij" : "Close";
  const newLabel = pl ? "Nowy wątek" : "New thread";
  const openLabel = pl ? "Otwórz wątek" : "Open thread";
  const failed = pl ? "Nie udało się utworzyć zrzutu." : "Couldn’t take the screenshot.";
  const unavailable = pl ? "Ten szkic jest teraz niedostępny." : "This draft is unavailable right now.";
  const name = pl ? "Zrzut Nostreki.png" : "Nostreka screenshot.png";
  const native = doc.getElementById("Browser:Screenshot");

  function element(tag, style, ...children) {
    const node = doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
    if (style) node.className = style;
    node.append(...children);
    return node;
  }
  function icon(symbol) {
    const image = element("img", "symbol");
    image.src = "chrome://browser/skin/zen-icons/" + symbol + ".svg";
    image.alt = "";
    image.draggable = false;
    return image;
  }
  function button(text, act, style = "", symbol, iconOnly = false) {
    const b = element("button", style);
    b.type = "button";
    if (symbol) b.append(icon(symbol));
    if (iconOnly) {
      b.setAttribute("aria-label", text);
      b.setAttribute("tooltiptext", text);
    } else b.append(text);
    b.addEventListener("click", act);
    return b;
  }

  // The other entry points (including Zen's site panel) keep the Gecko command.
  const command = doc.createXULElement("command");
  command.id = "nostreka-screenshot-command";
  command.addEventListener("command", start);
  native.after(command);
  doc.getElementById("key_screenshot")?.setAttribute("command", command.id);
  const trigger = button(label, start, "", "screenshot", true);
  shortcutTooltip(trigger, "key_screenshot", label);
  trigger.id = "nostreka-screenshot-button";
  trigger.setAttribute("skipintoolbarset", "true");
  trigger.addEventListener("mousedown", e => { e.preventDefault(); e.stopPropagation(); });
  trigger.addEventListener("click", e => e.stopPropagation());
  doc.getElementById("page-action-buttons").after(trigger);

  let finish, checkPage;
  return () => checkPage?.();

  function start() {
    if (doc.documentElement.matches("[inDOMFullscreen], [customizing]") || win.gDialogBox.isOpen) return;
    finish?.();
    doc.getElementById("nostreka-shot-notice")?.remove();
    const browser = win.gBrowser.selectedBrowser;
    const current = browser.browsingContext.currentWindowGlobal;
    const targets = targetsFor(browser);
    const uri = browser.currentURI;
    const page = targets.page && ["http", "https"].includes(uri.scheme) && !uri.userPass;
    const title = page && browser.contentTitle;
    const bounds = browser.getBoundingClientRect();
    const overlays = [...doc.querySelectorAll("#nostreka-recent:not([hidden]), #nostreka-tet-browser:not([hidden]), #urlbar[breakout-extend]")]
      .map(node => node.getBoundingClientRect());
    const { innerWidth: width, innerHeight: height } = win;
    const controller = new win.AbortController();
    const { signal } = controller;
    const dialog = element("dialog", "drawing");
    dialog.id = "nostreka-shot";
    dialog.setAttribute("aria-label", label);
    const warning = element("p", "warning");
    warning.setAttribute("role", "alert");
    const panel = element("section", "shot-panel");
    let url, blob, heading, metadata, editor, busy = false, space = targets.space;
    let refresh, copy, save, send, keepMetadata;
    const active = () => !signal.aborted && browser === win.gBrowser.selectedBrowser &&
      browser.browsingContext?.currentWindowGlobal === current && uri.equals(browser.currentURI);

    function close() {
      if (signal.aborted) return;
      controller.abort();
      finish = checkPage = null;
      if (url) win.URL.revokeObjectURL(url);
      dialog.close();
      dialog.remove();
    }
    finish = close;
    checkPage = () => win.queueMicrotask(() => { if (!active()) close(); });
    function done(text, open) {
      if (signal.aborted) return;
      close();
      const notice = element("div", "", text);
      notice.id = "nostreka-shot-notice";
      notice.setAttribute("role", "status");
      if (open) notice.append(button(openLabel, () => { notice.remove(); open(); }));
      doc.body.append(notice);
      win.setTimeout(() => notice.remove(), 5000);
    }
    function dismiss() {
      if (!editor?.current() || busy) return close();
      if (!keepMetadata()) return;
      if (send.disabled) { close(); editor.discardEmpty(); }
      else done(pl ? "Zachowano szkic." : "Draft saved.", editor.open);
    }
    function validate() {
      if (!active()) close();
      else if (editor && (!editor.live() || (!busy && !editor.current()))) done(unavailable);
      else refresh?.();
    }
    win.addEventListener("NostrekaFilesChanged", validate, { signal });
    win.addEventListener("TabSelect", () => win.queueMicrotask(validate), { signal });
    win.addEventListener("TabClose", () => win.queueMicrotask(validate), { signal });
    win.addEventListener("resize", () => { if (!blob) close(); }, { signal });
    win.addEventListener("unload", close, { signal });
    dialog.addEventListener("cancel", e => { e.preventDefault(); dismiss(); });
    dialog.addEventListener("pointerdown", e => {
      if (e.target === dialog && !dialog.classList.contains("drawing") && !busy) dismiss();
    });
    win.addEventListener("keydown", e => {
      if (e.isComposing) return;
      const key = e.key.toLowerCase();
      const accel = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      let action;
      if (key === "escape") action = () => {
        if (panel.classList.contains("zoomed")) panel.querySelector(".preview[aria-expanded=true]").click();
        else dismiss();
      };
      else if (accel && !e.altKey && !e.shiftKey && blob) {
        if (editor && key === "enter") action = () => send.click();
        if (!editor && key === "s") action = () => save.click();
        if (!editor && key === "c" && e.target.selectionStart === e.target.selectionEnd &&
            !String(win.getSelection())) action = () => copy.click();
      }
      if (!action) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      if (!e.repeat) action();
    }, { capture: true, signal });

    async function run(action, error) {
      if (!active()) return close();
      if (busy) return;
      busy = true;
      panel.inert = true;
      warning.textContent = "";
      try {
        await action();
      } catch {
        if (!active()) close();
        else if (!blob || (editor && !editor.current())) done(error, editor?.live() ? editor.open : null);
        else warning.textContent = error;
      } finally {
        busy = panel.inert = false;
      }
    }

    // Freeze the chrome document before adding any UI. The bitmap includes
    // remote frames, but not other windows, OS menus or the desktop.
    run(async () => {
      const bitmap = await win.browsingContext.currentWindowGlobal.drawSnapshot(
        new win.DOMRect(0, 0, width, height), win.devicePixelRatio, "white");
      const canvas = element("canvas");
      try {
        if (!active()) return close();
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext("2d").drawImage(bitmap, 0, 0);
      } finally { bitmap.close(); }
      const mark = element("div", "outline");
      mark.hidden = true;
      const bar = element("div", "snipbar");
      if (page && !native.disabled) {
        bar.append(button(pl ? "Widoczna część" : "Visible area", () => whole(false)),
          button(pl ? "Cała strona" : "Full page", () => whole(true)));
      }
      bar.append(button(pl ? "Anuluj · Esc" : "Cancel · Esc", close, "", "close", true));
      dialog.append(canvas, mark, bar);
      doc.body.append(dialog);
      dialog.showModal();
      let from;
      const point = e => [Math.max(0, Math.min(width, e.clientX)), Math.max(0, Math.min(height, e.clientY))];
      function rect(e) {
        const [x, y] = point(e);
        const [x0, y0] = from;
        return new win.DOMRect(Math.min(x0, x), Math.min(y0, y), Math.abs(x0 - x), Math.abs(y0 - y));
      }
      canvas.onpointerdown = e => {
        if (busy || from || e.button !== 0) return;
        e.preventDefault();
        canvas.setPointerCapture(e.pointerId);
        from = point(e);
        bar.hidden = true;
      };
      canvas.onpointermove = e => {
        if (!from || !canvas.hasPointerCapture(e.pointerId)) return;
        const r = rect(e);
        mark.hidden = false;
        Object.assign(mark.style, { top: r.top + "px", left: r.left + "px", width: r.width + "px", height: r.height + "px" });
      };
      canvas.onpointercancel = () => { from = null; mark.hidden = true; bar.hidden = false; };
      canvas.onpointerup = e => {
        if (!from || !canvas.hasPointerCapture(e.pointerId)) return;
        const r = rect(e);
        if (r.width < 2 || r.height < 2) return canvas.onpointercancel();
        from = null;
        run(async () => {
          const x = n => Math.round(n * canvas.width / width);
          const y = n => Math.round(n * canvas.height / height);
          const crop = new win.OffscreenCanvas(x(r.right) - x(r.left), y(r.bottom) - y(r.top));
          crop.getContext("2d").drawImage(canvas, -x(r.left), -y(r.top));
          const inside = page && r.left >= bounds.left && r.top >= bounds.top && r.right <= bounds.right &&
            r.bottom <= bounds.bottom && !overlays.some(b => b.left < r.right && b.right > r.left &&
              b.top < r.bottom && b.bottom > r.top);
          show(await crop.convertToBlob(), inside);
        }, failed);
      };
    }, failed);

    function whole(full) {
      run(async () => {
        const region = await (full ? ScreenshotsUtils.fetchFullPageBounds(browser) : ScreenshotsUtils.fetchVisibleBounds(browser));
        if (!active()) return close();
        const canvas = await ScreenshotsUtils.createCanvas(region, browser);
        show(await canvas.convertToBlob(), true, full);
      }, failed);
    }

    function show(result, inside, full) {
      if (!active()) return close();
      blob = result;
      url = win.URL.createObjectURL(blob);
      heading = full ? (pl ? "Zrzut całej strony" : "Full page screenshot") :
        inside ? (pl ? "Wycinek strony" : "Page snippet") : (pl ? "Wycinek okna" : "Window snippet");
      if (inside) {
        const address = new URL(uri.spec);
        metadata = [title, address.origin + address.pathname].filter(Boolean).join("\n");
      }
      dialog.className = "";
      dialog.replaceChildren(panel);
      picker();
    }
    function header(text) {
      panel.classList.remove("zoomed");
      return element("div", "shot-row", element("h2", "", text), button(closeLabel, dismiss, "", "close", true));
    }
    function preview(src = url) {
      const pic = element("img");
      pic.src = src;
      pic.alt = heading;
      pic.draggable = false;
      const zoom = button("", () => {
        const large = zoom.getAttribute("aria-expanded") !== "true";
        panel.querySelector(".preview[aria-expanded=true]")?.setAttribute("aria-expanded", "false");
        panel.classList.toggle("zoomed", large);
        zoom.setAttribute("aria-expanded", String(large));
      }, "preview");
      zoom.setAttribute("aria-label", pl ? "Powiększ zrzut" : "Enlarge screenshot");
      zoom.append(pic);
      return zoom;
    }
    function picker() {
      editor = null;
      warning.textContent = "";
      copy = button(pl ? "Kopiuj" : "Copy", () => run(async () => {
        const bytes = await blob.arrayBuffer();
        if (!active()) return close();
        BrowserUtils.copyImageToClipboard(bytes);
        done(pl ? "Skopiowano obraz do schowka." : "Image copied.");
      }, pl ? "Nie udało się skopiować obrazu." : "Couldn’t copy the image."), "action", "edit-copy");
      save = button(pl ? "Zapisz…" : "Save…", () => run(async () => {
        const fp = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
        fp.init(win.browsingContext, pl ? "Zapisz zrzut" : "Save screenshot", Ci.nsIFilePicker.modeSave);
        fp.defaultString = name;
        fp.defaultExtension = "png";
        fp.appendFilter("PNG", "*.png");
        const result = await new Promise(resolve => fp.open(resolve));
        if (![Ci.nsIFilePicker.returnOK, Ci.nsIFilePicker.returnReplace].includes(result)) return;
        const data = new Uint8Array(await blob.arrayBuffer());
        if (!active()) return close();
        await IOUtils.write(fp.file.path, data, { mode: result === Ci.nsIFilePicker.returnOK ? "create" : "overwrite" });
        done(pl ? "Zapisano zrzut." : "Screenshot saved.");
      }, pl ? "Nie udało się zapisać obrazu." : "Couldn’t save the image."), "action", "downloads");
      const actions = element("div", "shot-row", copy, save, button(retry, start, "", "arrow-rotate-anticlockwise", true));
      const select = element("select");
      select.setAttribute("aria-label", "Space");
      const input = element("input");
      input.type = "search";
      input.autocomplete = "off";
      input.placeholder = pl ? "Znajdź wątek" : "Find a thread";
      input.setAttribute("aria-label", input.placeholder);
      const list = element("div", "destinations");
      const section = element("div", "dest", element("div", "shot-row",
        element("strong", "", pl ? "Dodaj do wątku" : "Add to thread"), select),
        element("label", "search", icon("search-glass"), input), list);
      panel.replaceChildren(header(heading), preview(), actions, section, warning);
      const normalize = s => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replaceAll("ł", "l");
      let rows;
      function filter() {
        const query = normalize(input.value.trim());
        list.replaceChildren();
        for (const target of rows) {
          const { row, title, host } = target;
          if (row && !normalize([title, row.draft, host].join(" ")).includes(query)) continue;
          const choose = button("", () => run(async () => {
            const file = { name, mime: "image/png", base64: new Uint8Array(await blob.arrayBuffer()).toBase64() };
            if (!active()) return close();
            editor = await targets.attach(target, file, signal);
            if (!active()) return close();
            compose(target);
          }, unavailable), row ? "target" : "target new", row ? "selectable/chat" : "plus");
          choose.append(element("bdi", "", title || newLabel), element("small", "",
            row?.draft ? (pl ? "Szkic · " : "Draft · ") + host : host));
          list.append(choose);
        }
      }
      refresh = () => {
        const spaces = targets.spaces();
        select.replaceChildren(...spaces.map(s => {
          const option = element("option", "", spaceLabel(s, t));
          option.value = s.id;
          return option;
        }));
        select.hidden = spaces.length < 2;
        select.value = space;
        rows = targets.list(space);
        section.hidden = !rows.length && !spaces.some(s => s.id !== space && targets.list(s.id).length);
        filter();
      };
      select.onchange = () => { space = select.value; refresh(); };
      input.oninput = filter;
      section.onkeydown = e => {
        if (e.isComposing || e.target === select) return;
        if (e.key === "Enter" && e.target === input) list.firstElementChild?.click();
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const next = e.key === "ArrowDown" ? e.target.nextElementSibling : e.target.previousElementSibling;
          (e.target === input ? list.firstElementChild : next || input)?.focus();
        }
      };
      if (blob.size > 10 * 1024 * 1024) {
        refresh = null;
        section.replaceChildren(pl ? "Do wątku możesz dodać obraz do 10 MiB." : "Choose an image up to 10 MiB for a thread.");
      } else refresh();
      win.requestAnimationFrame(() => (section.hidden || !input.isConnected ? copy : input).focus());
    }
    function compose({ title, host, spaceId }) {
      refresh = null;
      let draft = editor.draft;
      const text = element("textarea");
      text.maxLength = 120000;
      text.placeholder = pl ? "Dopisz wiadomość…" : "Add a message…";
      text.setAttribute("aria-label", pl ? "Wiadomość" : "Message");
      text.value = draft.text;
      const include = element("input");
      include.type = "checkbox";
      const info = element("div", "details", metadata || "");
      info.hidden = true;
      include.onchange = () => { info.hidden = !include.checked; };
      const address = element("label", "meta", include, pl ? "Dołącz tytuł i adres strony" : "Include page title and address");
      const target = button("", () => {
        if (!update(editor.imageId)) return;
        editor.discardEmpty();
        picker();
      }, "target picked", "selectable/chat");
      target.append(element("bdi", "", title || newLabel), element("small", "", pl ? "Zmień" : "Change"));
      const space = targets.spaces().find(s => s.id === spaceId);
      const details = [space && spaceLabel(space, t), host].filter(Boolean).join(" · ");
      const files = element("div", "files");
      const message = () => include.checked ? [text.value, metadata].filter(Boolean).join("\n\n") : text.value;
      keepMetadata = () => !include.checked || update(null, message());
      const open = button(openLabel, () => {
        if (!keepMetadata()) return;
        close();
        editor.open();
      }, "link");
      send = button(pl ? "Wyślij" : "Send", () => run(async () => {
        if (await editor.send(message())) done(pl ? "Wysłano wiadomość." : "Message sent.", editor.open);
        else if (!editor.current()) done(unavailable);
        else warning.textContent = pl ? "Otwórz wątek, żeby sprawdzić, co blokuje wysyłkę." :
          "Open the thread to check what’s blocking delivery.";
      }, pl ? "Nie potwierdzono wysyłki. Sprawdź wątek." : "Send not confirmed. Check the thread."), "send", "arrow-up");
      const box = element("div", "edit", files, address, info, text, element("div", "shot-row", open, send));
      const context = draft.quote || draft.reply?.text || draft.point?.label;
      if (context) box.prepend(element("div", "details", context));
      panel.replaceChildren(header(pl ? "Szkic wiadomości" : "Message draft"), target,
        element("div", "details", details), box, warning,
        element("small", "", pl ? "Zamknięcie zachowa szkic w tym wątku." : "Closing keeps the draft in this thread."));
      function render() {
        panel.classList.remove("zoomed");
        files.replaceChildren();
        const images = element("div", "images");
        files.append(images);
        const attached = draft.files?.some(f => f.id === editor.imageId);
        if (!attached) include.checked = false;
        address.hidden = !attached || !metadata;
        info.hidden = !include.checked;
        target.disabled = !attached;
        target.lastElementChild.hidden = !attached;
        for (const f of draft.files || []) {
          const shot = f.id === editor.imageId;
          const remove = button((pl ? "Odłącz " : "Remove ") + f.name, () => update(f.id), "remove", "close", true);
          const item = element("div", shot ? "image" : "file", shot ? preview() : element("bdi", "", f.name), remove);
          if (shot) images.append(item);
          else {
            files.append(item);
            if (f.mime === "image/png") editor.thumbnail(f.id).then(src => {
              if (!src || !item.isConnected) return;
              item.className = "image";
              item.firstChild.replaceWith(preview(src));
              images.prepend(item);
            }).catch(() => {}); // The filename and removal action stay usable.
          }
        }
      }
      function update(id, value = text.value) {
        try {
          draft = editor.edit(value, id);
          if (id) render();
          send.disabled = !text.value.trim() && !draft.files?.length && !draft.quote && !draft.reply;
          return true;
        } catch { done(unavailable); return false; }
      }
      text.oninput = () => update();
      render();
      win.requestAnimationFrame(() => { text.focus(); text.setSelectionRange(text.value.length, text.value.length); });
    }
  }
}

// SPDX-License-Identifier: MPL-2.0
import { call, subscribe } from "./bridge.js";
import { t } from "./ui.js";

document.title = t("Files", "Pliki");
document.querySelector("main").textContent = t("Opening file…", "Otwieranie pliku…");
let active = true;
let objectURL;
function clear() {
  active = false;
  document.title = t("Files", "Pliki");
  document.body.replaceChildren();
  if (objectURL) URL.revokeObjectURL(objectURL);
}

subscribe(event => { if (event.type === "clear") clear(); });
window.addEventListener("pagehide", clear, { once: true });
window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });

async function display() {
  const file = await call("ready");
  if (!active) return;
  const bytes = Uint8Array.fromBase64(file.base64);
  const mime = file.mime.split(";")[0].toLowerCase();
  objectURL = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const title = document.createElement("strong");
  title.textContent = document.title = file.name;
  const download = document.createElement("a");
  download.href = objectURL;
  download.download = file.name;
  download.textContent = t("Save a copy", "Zapisz kopię");
  const bar = document.createElement("header");
  bar.append(title, download);
  document.body.replaceChildren(bar);
  if (mime === "text/html") {
    const frame = document.createElement("iframe");
    frame.title = file.name;
    // The authored document has an opaque origin. No navigation of the parent,
    // popups, forms, storage, network requests or access to the view bridge.
    frame.sandbox = "allow-scripts";
    const policy = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; " +
      "style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; " +
      "worker-src blob:; form-action 'none'; base-uri 'none'";
    frame.srcdoc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="' +
      policy + '">' + new TextDecoder().decode(bytes);
    document.body.append(frame);
  } else if (mime === "application/pdf") {
    const frame = document.createElement("iframe");
    frame.title = file.name;
    frame.src = objectURL;
    document.body.append(frame);
  } else if (/^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(mime)) {
    const image = document.createElement("img");
    image.src = objectURL;
    image.alt = file.name;
    document.body.append(image);
  } else if (mime.startsWith("text/") || mime === "application/json") {
    const pre = document.createElement("pre");
    pre.textContent = new TextDecoder().decode(bytes);
    document.body.append(pre);
  } else {
    const main = document.createElement("main");
    main.textContent = t("Save a copy to open this file in another app.", "Zapisz kopię, aby otworzyć plik w innej aplikacji.");
    document.body.append(main);
  }
}

display().catch(error => {
  if (active) document.querySelector("main").textContent = error.message || t("File unavailable.", "Plik jest niedostępny.");
});

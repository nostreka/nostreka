// SPDX-License-Identifier: MPL-2.0
// Small pictures for the files on screen. A photo gives the one from its first bytes, so a folder of them stays cheap.
import { embeddedPreview, headLength } from "../photo-preview.mjs";
import { el, request } from "./ui.js";

const readable = /\.(?:jpe?g|png|gif|webp|avif|bmp|svg)$/i;
const maxWhole = 8 * 1024 * 1024, side = 320, kept = 400, atOnce = 4;
// An address by file and version, or null for a file without a picture.
const known = new Map();
export function forgetThumbnails() {
  for (const url of known.values()) if (url) URL.revokeObjectURL(url);
  known.clear();
}

const revisionOf = file => file.hit?.revisionId ?? file.revisionId;
const bytesOf = ({ bytes, base64 }) => bytes ?? Uint8Array.fromBase64(base64);
const small = (name, bytes) => {
  const picture = /\.jpe?g$/i.test(name) && embeddedPreview(bytes);
  return picture && new Blob([picture], { type: "image/jpeg" });
};

async function shrink(blob) {
  // A drawing has no pixels to spare.
  if (blob.type === "image/svg+xml") return blob;
  const picture = await createImageBitmap(blob);
  const scale = Math.min(1, side / Math.min(picture.width, picture.height));
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(picture.width * scale)), Math.max(1, Math.round(picture.height * scale)));
  canvas.getContext("2d").drawImage(picture, 0, 0, canvas.width, canvas.height);
  picture.close();
  return canvas.convertToBlob({ type: "image/webp", quality: .8 });
}

async function read(file) {
  const { name, kind, entry } = file;
  if (kind === "folder") {
    if (entry.dataless) return;
    if (/\.jpe?g$/i.test(name) && entry.size > 2 * headLength) {
      const picture = small(name, bytesOf(await request("spaceFilesDownloadChunk", { path: entry.path, offset: 0, length: headLength })));
      if (picture) return picture;
    }
    if (entry.size > maxWhole) return;
    const { mime, text, base64 } = await request("spaceFilesRead", { path: entry.path });
    return shrink(new Blob([text ?? bytesOf({ base64 })], { type: mime }));
  }
  const id = file.item.id, versionId = revisionOf(file);
  // The first part also tells the size. Only the home's own files have parts.
  const start = await request("savedChunk", { id, versionId, offset: 0 }).catch(error => { if (![403, 404].includes(error.status)) throw error; });
  const picture = start && small(name, bytesOf(start));
  if (picture) return picture;
  if (start?.size > maxWhole) return;
  const { mime, base64 } = await request("previewSaved", { id, versionId });
  return shrink(new Blob([bytesOf({ base64 })], { type: mime }));
}

export function thumbnails() {
  const waiting = [], files = new Map();
  let running = 0;
  const observer = globalThis.IntersectionObserver && new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      observer.unobserve(target);
      waiting.push(target);
    }
    next();
  }, { rootMargin: "200px" });
  const keyOf = file => JSON.stringify([file.spaceId, file.key, revisionOf(file)]);
  function put(tile, url) {
    tile.classList.add("has-picture");
    tile.replaceChildren(Object.assign(el("img"), { alt: "", src: url, draggable: false }));
  }
  async function load(tile) {
    const file = files.get(tile);
    // What scrolled out with an older list needs no picture any more.
    if (!file || !tile.isConnected) return;
    const key = keyOf(file);
    try {
      if (!known.has(key)) {
        const blob = await read(file);
        known.set(key, blob ? URL.createObjectURL(blob) : null);
        for (const [old, url] of known) {
          if (known.size <= kept) break;
          if (url) URL.revokeObjectURL(url);
          known.delete(old);
        }
      }
      if (known.get(key)) put(tile, known.get(key));
    } catch (error) {
      // The icon stays. A picture that cannot be read will not turn into one, a lost connection can return.
      if (error.status === undefined && error.name !== "AbortError") known.set(key, null);
    }
  }
  function next() {
    while (running < atOnce && waiting.length) {
      running++;
      void load(waiting.shift()).finally(() => { running--; next(); });
    }
  }
  return {
    // Before the tiles are drawn again.
    clear() {
      observer?.disconnect();
      waiting.length = 0;
      files.clear();
    },
    add(tile, file) {
      if (!observer || !["folder", "saved"].includes(file.kind) || !readable.test(file.name)) return;
      const url = known.get(keyOf(file));
      if (url) put(tile, url);
      else if (url === undefined) {
        files.set(tile, file);
        observer.observe(tile);
      }
    },
  };
}

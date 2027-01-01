// SPDX-License-Identifier: MPL-2.0
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { imageSize } from "image-size";
import createCore from "tesseract.js-core/tesseract-core-simd-lstm.js";
import { getDocumentProxy, renderPageAsImage } from "unpdf";

// Bound the decoded source separately from the bitmap passed to Tesseract.
const maxPixels = 50_000_000;
const maxPages = 12;
const minConfidence = 85;
const model = new URL(import.meta.resolve("@tesseract.js-data/pol/4.0.0_best_int/pol.traineddata.gz"));

function scaleFor(width, height) {
  return Math.min(2400 / Math.max(width, height), Math.sqrt(4_000_000 / (width * height)));
}

async function photo(bytes) {
  const { type, width, height } = imageSize(bytes);
  if (!["png", "jpg", "webp"].includes(type)) throw new Error("Unsupported image");
  if (width * height > maxPixels) throw Object.assign(new Error("Image too large"), { status: 413 });
  return loadImage(bytes);
}

async function raster(pdf, number) {
  const page = await pdf.getPage(number);
  try {
    const { width, height } = page.getViewport({ scale: 1 });
    const scale = Math.min(3, scaleFor(width, height));
    if (!(width * scale >= 1 && height * scale >= 1)) return;
    // PDF.js can finish rendering a white page after discarding its image.
    // These warnings are the only signal. Each reader worker renders one page at a time.
    const warn = console.warn;
    let dropped = false;
    try {
      console.warn = (message, ...args) => {
        if (/Image exceeded maximum allowed size|Unable to decode image/.test(message)) dropped = true;
        else warn(message, ...args);
      };
      const bitmap = await renderPageAsImage(pdf, number, { scale, canvasImport: () => import("@napi-rs/canvas") });
      if (!dropped) return loadImage(bitmap);
    } finally { console.warn = warn; }
  } finally { page.cleanup(); }
}

// A high average confidence cannot vouch for a digit in a deadline. Include
// partial dates, Polish month names and Roman months even if a digit was lost.
const date = /\d\s*[./–-]\s*\d|\b(?:19|20)\d{2}\b|\d\s+[IVX]{1,4}\b|stycz|lut(?:y|ego)|mar(?:zec|ca)|kwie(?:cień|tnia)|\bmaj(?:a)?\b|czerw(?:iec|ca)|lip(?:iec|ca)|sierp|wrze(?:sień|śnia)|paździer|listopad|grud(?:zień|nia)/iu;

function recognize(core, api, image, deadline) {
  const scale = Math.min(1, scaleFor(image.width, image.height));
  const w = Math.floor(image.width * scale), h = Math.floor(image.height * scale);
  if (!w || !h) return;
  const ptr = core._malloc(w * h * 4);
  if (!ptr) return;
  let best, completed = 0;
  try {
    // Auto layout can read sideways lines. Try the other orientations if it struggles.
    for (const turn of [0, 2, 1, 3]) {
      if (performance.now() >= deadline) break;
      const canvas = createCanvas(turn % 2 ? h : w, turn % 2 ? w : h);
      const { width, height } = canvas, ctx = canvas.getContext("2d");
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, width, height);
      ctx.translate(width / 2, height / 2);
      ctx.rotate(turn * Math.PI / 2);
      ctx.drawImage(image, -w / 2, -h / 2, w, h);
      core.HEAPU8.set(canvas.data(), ptr);
      api.SetImage(ptr, width, height, 4, width * 4);
      api.SetSourceResolution(200);
      if (api.Recognize(null) !== 0) continue;
      completed++;
      const text = api.GetUTF8Text().trim(), confidence = api.MeanTextConf();
      if (!/[\p{L}\d]/u.test(text) || confidence <= (best?.confidence ?? -1)) continue;
      best = { text, confidence };
      if (confidence >= minConfidence) break;
    }
  } finally { core._free(ptr); }
  if (best) return { text: best.text, ocr: best.confidence < minConfidence || date.test(best.text) ? "uncertain" : "recognized" };
  if (completed === 4) return { empty: true };
}

// Runs inside file-text's disposable worker. The WASM filesystem holds the
// packaged Polish model in memory. No download, disk cache or nested worker.
export async function recognizePages(bytes, pages, kind) {
  if (!pages.some(page => !page.text.trim())) return;
  const deadline = performance.now() + 60_000;
  const source = kind === "image" && await photo(bytes);
  let pdf, core, api;
  try {
    if (kind === "pdf") pdf = await getDocumentProxy(new Uint8Array(bytes), { maxImageSize: maxPixels });
    core = await createCore({ TesseractProgress() {
      if (performance.now() >= deadline) throw new Error("OCR time limit");
    } });
    core.FS.writeFile("pol.traineddata", gunzipSync(await readFile(model)));
    api = new core.TessBaseAPI();
    if (api.Init(".", "pol", core.OEM_LSTM_ONLY) !== 0) return;
    api.SetPageSegMode(core.PSM_AUTO);
    let remaining = source ? 1 : maxPages;
    for (const [i, page] of pages.entries()) {
      if (page.text.trim()) continue;
      if (!remaining-- || performance.now() >= deadline) break;
      const image = source || await raster(pdf, i + 1).catch(() => null);
      if (image) Object.assign(page, recognize(core, api, image, deadline));
    }
  } catch {
    // OCR is optional. Keep the text layer and any pages already recognized.
  } finally {
    if (api) { api.End(); core.destroy(api); }
    await pdf?.loadingTask.destroy();
  }
}

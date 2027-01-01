// SPDX-License-Identifier: MPL-2.0
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { fail } from "../shared/seszat.mjs";

// The text of a PDF, image, Word or plain text file, read in a separate thread with a memory and time limit,
// so an odd or hostile file can neither stop the home nor grow without bound.
const maxBytes = 25 * 1024 * 1024;
const maxText = 40_000;
const word = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export function kindOf({ name = "", mime = "" }) {
  if (mime === "application/pdf" || /\.pdf$/i.test(name)) return "pdf";
  if (mime === word || /\.docx$/i.test(name)) return "docx";
  if (/^image\/(?:png|jpeg|webp)$/i.test(mime) || /\.(?:png|jpe?g|webp)$/i.test(name)) return "image";
  if (/^text\/|^application\/(?:json|xml|csv)\b/.test(mime) || /\.(?:txt|md|csv|json|xml|html?|ics|eml)$/i.test(name)) return "text";
}

// A PDF page is one part and so is a section of a Word document, or several when it is long. Pages without text are
// left out, so `pages` and `blank` tell how many a PDF has.
export async function documentParts({ name, mime, base64 }, { signal } = {}) {
  const kind = kindOf({ name, mime });
  if (!kind) fail(400, "Only PDF, PNG, JPEG, WebP, Word (.docx) and text files can be read here. Start a matter for " + name + ".");
  if (base64.length * 0.75 > maxBytes) fail(413, name + " is too large to read here. Start a matter for it.");
  signal?.throwIfAborted();
  const worker = new Worker(new URL(import.meta.url), { workerData: { kind, bytes: Buffer.from(base64, "base64") },
    resourceLimits: { maxOldGenerationSizeMb: 512 }, stdout: true, stderr: true });
  const stop = AbortSignal.any([AbortSignal.timeout(kind === "pdf" || kind === "image" ? 90_000 : 30_000), ...(signal ? [signal] : [])]);
  let pages, original;
  try {
    pages = await new Promise((resolve, reject) => {
      worker.on("message", message => {
        if (message.original) original = message.original;
        else resolve(message);
      });
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("The reader stopped.")));
      stop.addEventListener("abort", () => reject(stop.reason), { once: true });
    });
  } catch {
    signal?.throwIfAborted();
    if (original) pages = original;
    else fail(400, name + " could not be read. It may be damaged or protected with a password.");
  } finally { await worker.terminate(); }
  if (pages.tooLarge) fail(413, name + " exceeds the image size limit.");
  const paged = kind === "pdf" || kind === "image";
  const parts = pages.flatMap(({ text, section, ocr }, i) => !text.trim() ? [] : split(text).map((text, n) =>
    ({ text, ...(paged && { page: i + 1 }), ...(ocr && { ocr }), ...(section && { section }), ...(n && { continued: true }) })));
  const blank = paged ? pages.filter(page => !page.text.trim()) : [];
  return { kind, pages: pages.length, blank: blank.length, unread: blank.filter(page => !page.empty).length, parts };
}

// Returns consecutive parts from `from`. The labels show the page or section of each.
export async function fileText(file, { from = 1, signal } = {}) {
  const { name } = file;
  const { kind, pages, blank, unread, parts: found } = await documentParts(file, { signal });
  const coverage = kind === "pdf" || kind === "image" ? { pages, ...(blank && { blankPages: blank }), ...(unread && { unreadPages: unread }) } : {};
  if (!found.length) {
    return { name, ...coverage, text: "",
      note: "No readable text. Check the original scan or photo." };
  }
  const parts = found.map(({ text, page, section, continued, ocr }) => {
    const label = page ? "page " + page : section && "section: " + section;
    const source = ocr ? ", OCR " + ocr : "";
    return (label ? `[${label}${source}${continued ? ", continued" : ""}]\n` : "") + text;
  });
  if (from > parts.length) fail(400, name + " has " + parts.length + " parts.");
  let size = 0, next = from;
  while (next <= parts.length && (size += parts[next - 1].length + 1) <= maxText) next++;
  const note = found.some(part => part.ocr) ? "OCR may be wrong. Check dates against the original. Never infer a legal deadline from OCR alone." : undefined;
  return { name, ...coverage, ...(note && { note }), parts: parts.length, from, to: next - 1,
    ...(next <= parts.length && { next }), text: parts.slice(from - 1, next - 1).join(kind === "pdf" ? "\n" : "") };
}

// Stretches of at most 20,000 characters, so that at least one always fits an answer.
function split(text) {
  const parts = [];
  for (let at = 0; at < text.length || !parts.length;) {
    const line = text.lastIndexOf("\n", at + 20_000);
    const end = at + 20_000 >= text.length ? text.length : line > at ? line + 1 : at + 20_000;
    parts.push(text.slice(at, end));
    at = end;
  }
  return parts;
}

async function read({ kind, bytes }) {
  if (kind === "image") return [{ text: "" }];
  if (kind === "pdf") {
    const { extractText, getDocumentProxy } = await import("unpdf");
    const { text } = await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: false });
    return text.map(text => ({ text }));
  }
  if (kind === "text") {
    try { return [{ text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }]; }
    // Older Polish files are often in the Windows encoding.
    catch { return [{ text: new TextDecoder("windows-1250").decode(bytes) }]; }
  }
  const [{ default: Zip }, { DOMParser, onErrorStopParsing }] = await Promise.all([import("adm-zip"), import("@xmldom/xmldom")]);
  const zip = new Zip(Buffer.from(bytes));
  function xml(path) {
    const entry = zip.getEntry(path);
    if (entry?.header.size > 50 * 1024 * 1024) throw new Error("Too large.");
    return entry && new DOMParser({ onError: onErrorStopParsing }).parseFromString(entry.getData().toString("utf8"), "text/xml");
  }
  const document = xml("word/document.xml");
  if (!document) throw new Error("No document.");
  const inside = (node, name) => { for (let at = node?.firstChild; at; at = at.nextSibling) if (at.nodeName === name) return at; };
  const value = node => node?.getAttribute("w:val");
  // Word marks a heading by its outline level, set on the paragraph or on a style, also an inherited one. 9 is body text.
  const styles = new Map(Array.from(xml("word/styles.xml")?.getElementsByTagName("w:style") ?? [], style =>
    [style.getAttribute("w:styleId"), style]));
  function heading(paragraph) {
    let properties = inside(paragraph, "w:pPr"), id = value(inside(properties, "w:pStyle"));
    for (const seen = new Set();;) {
      const level = value(inside(properties, "w:outlineLvl"));
      if (level) return Number(level) < 9;
      const style = !seen.has(id) && styles.get(id);
      if (!style) return false;
      seen.add(id);
      if (/^(?:heading [1-9]|title)$/i.test(value(inside(style, "w:name")))) return true;
      properties = inside(style, "w:pPr");
      id = value(inside(style, "w:basedOn"));
    }
  }
  const sections = [];
  let out = [], section;
  (function walk(node) {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      const start = out.length;
      if (child.nodeName === "w:t") out.push(child.textContent);
      else if (child.nodeName === "w:tab" && node.nodeName === "w:r") out.push("\t");
      else if (child.nodeName === "w:br" || child.nodeName === "w:cr") out.push("\n");
      else if (child.nodeName !== "w:del" && child.nodeName !== "mc:Fallback") walk(child);
      if (child.nodeName === "w:p") {
        const title = heading(child) && out.slice(start).join("").replace(/\s+/g, " ").trim();
        if (title) {
          sections.push({ text: out.splice(0, start).join(""), section });
          section = title.slice(0, 200);
        }
        out.push("\n");
      }
      if (child.nodeName === "w:tc") out.push("\t");
    }
  })(document);
  return [...sections, { text: out.join(""), section }];
}

async function readPages({ kind, bytes }) {
  const pages = await read({ kind, bytes });
  if ((kind === "pdf" || kind === "image") && pages.some(page => !page.text.trim())) {
    // A failed or timed out scan must not hide the searchable pages of a mixed PDF.
    if (kind === "pdf") parentPort.postMessage({ original: pages });
    const { recognizePages } = await import("./file-ocr.mjs");
    try { await recognizePages(bytes, pages, kind); }
    catch (error) {
      if (error.status !== 413) throw error;
      return { tooLarge: true };
    }
  }
  return pages;
}

if (!isMainThread && workerData?.kind) parentPort.postMessage(await readPages(workerData));

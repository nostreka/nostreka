// SPDX-License-Identifier: MPL-2.0
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { fail } from "../shared/seszat.mjs";

// The text of a PDF, Word or plain text file, read in a separate thread with a memory and time limit,
// so an odd or hostile file can neither stop the home nor grow without bound.
const maxBytes = 25 * 1024 * 1024;
const maxText = 40_000;
const word = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export function kindOf({ name = "", mime = "" }) {
  if (mime === "application/pdf" || /\.pdf$/i.test(name)) return "pdf";
  if (mime === word || /\.docx$/i.test(name)) return "docx";
  if (/^text\/|^application\/(?:json|xml|csv)\b/.test(mime) || /\.(?:txt|md|csv|json|xml|html?|ics|eml)$/i.test(name)) return "text";
}

// Returns consecutive parts from `from`. A PDF page is one part, or several when it is long.
export async function fileText({ name, mime, base64 }, { from = 1, signal } = {}) {
  const kind = kindOf({ name, mime });
  if (!kind) fail(400, "Only PDF, Word (.docx) and text files can be read here. Start a matter for " + name + ".");
  if (base64.length * 0.75 > maxBytes) fail(413, name + " is too large to read here. Start a matter for it.");
  signal?.throwIfAborted();
  const worker = new Worker(new URL(import.meta.url), { workerData: { kind, bytes: Buffer.from(base64, "base64") },
    resourceLimits: { maxOldGenerationSizeMb: 512 }, stdout: true, stderr: true });
  const stop = AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
  let pages;
  try {
    pages = await new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("The reader stopped.")));
      stop.addEventListener("abort", () => reject(stop.reason), { once: true });
    });
  } catch {
    signal?.throwIfAborted();
    fail(400, name + " could not be read. It may be damaged or protected with a password.");
  } finally { void worker.terminate(); }
  if (!pages.some(page => page.trim())) {
    return { name, ...(kind === "pdf" && { pages: pages.length }), text: "",
      note: "This file holds no text. It is probably a scan or photos. Start a matter to read it." };
  }
  // Pages without text are left out. The labels show which ones.
  const parts = pages.flatMap((page, i) => !page.trim() ? [] : split(page).map((text, n) =>
    (kind === "pdf" ? `[page ${i + 1}${n ? ", continued" : ""}]\n` : "") + text));
  if (from > parts.length) fail(400, name + " has " + parts.length + " parts.");
  let size = 0, next = from;
  while (next <= parts.length && (size += parts[next - 1].length + 1) <= maxText) next++;
  return { name, ...(kind === "pdf" && { pages: pages.length }), parts: parts.length, from, to: next - 1,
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
  if (kind === "pdf") {
    const { extractText, getDocumentProxy } = await import("unpdf");
    const { text } = await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: false });
    return text;
  }
  if (kind === "text") {
    try { return [new TextDecoder("utf-8", { fatal: true }).decode(bytes)]; }
    // Older Polish files are often in the Windows encoding.
    catch { return [new TextDecoder("windows-1250").decode(bytes)]; }
  }
  const [{ default: Zip }, { DOMParser, onErrorStopParsing }] = await Promise.all([import("adm-zip"), import("@xmldom/xmldom")]);
  const entry = new Zip(Buffer.from(bytes)).getEntry("word/document.xml");
  if (!entry || entry.header.size > 50 * 1024 * 1024) throw new Error("No document.");
  const out = [];
  (function walk(node) {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeName === "w:t") out.push(child.textContent);
      else if (child.nodeName === "w:tab" && node.nodeName === "w:r") out.push("\t");
      else if (child.nodeName === "w:br" || child.nodeName === "w:cr") out.push("\n");
      else if (child.nodeName !== "w:del" && child.nodeName !== "mc:Fallback") walk(child);
      if (child.nodeName === "w:p") out.push("\n");
      if (child.nodeName === "w:tc") out.push("\t");
    }
  })(new DOMParser({ onError: onErrorStopParsing }).parseFromString(entry.getData().toString("utf8"), "text/xml"));
  return [out.join("")];
}

if (!isMainThread && workerData?.kind) parentPort.postMessage(await read(workerData));

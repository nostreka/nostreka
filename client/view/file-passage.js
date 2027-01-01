// SPDX-License-Identifier: MPL-2.0
// Where the text of a PDF or Word document matched a search, so that the reader can open right there.

// The passage belongs to the version that was searched. Another one can say it elsewhere or not at all.
export function passageOf({ hit }, query) {
  const { kind, page, section, text, ocr } = hit?.match ?? {};
  if (kind === "content") return { revisionId: hit.revisionId, page, section, quote: text, query, ...(ocr && { ocr }) };
}

// A project file can change between finding a scan and opening it from the parent Space.
export async function readPreview(request, { kind, spaceId, path }, passage) {
  const revisionId = passage?.ocr ? passage.revisionId : undefined;
  const missing = () => Object.assign(new Error("Scan revision unavailable"), { status: 410 });
  if (passage?.ocr && !revisionId) throw missing();
  const data = kind === "project" ? await request("projectDocuments", { project: spaceId, name: path, revisionId }) :
    await request("spaceFilesRead", { path, revisionId });
  if (revisionId && data.revisionId !== revisionId) throw missing();
  return data;
}

// The search reads a document without its layout, so the quotation is found again without any white space.
const squeeze = text => text.normalize("NFKC").replace(/[\u00AD\s]+/g, "").toLowerCase();

// The number of the line with the words of the query, for the plain text of a Word document.
export function passageLine(text, { quote, query = "", section = "" }) {
  const starts = [];
  let whole = "";
  for (const line of text.split("\n")) {
    starts.push(whole.length);
    whole += squeeze(line);
  }
  const excerpt = squeeze(quote);
  const at = whole.indexOf(excerpt, Math.max(0, whole.indexOf(squeeze(section))));
  if (!excerpt || at < 0) return;
  const inside = [query, ...query.split(/\s+/)].map(words => excerpt.indexOf(squeeze(words))).find(found => found >= 0) ?? 0;
  return starts.findLastIndex(start => start <= at + inside) + 1;
}

// The PDF viewers of Chrome and Firefox open this page and mark the words on it.
export function pdfPosition({ page, ocr, quote = "", query = "" } = {}) {
  if (!page) return "";
  if (ocr) return "page=" + page + "&";
  const phrase = squeeze(quote).includes(squeeze(query));
  return "page=" + page + "&" + (query ? "search=" + encodeURIComponent(query) + "&phrase=" + phrase + "&" : "");
}

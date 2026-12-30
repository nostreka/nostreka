// SPDX-License-Identifier: MPL-2.0
// Judges what an agent handed over in each turn. It sees only files and tool results.
import { execFileSync } from "node:child_process";
import { inflateRawSync, inflateSync } from "node:zlib";

/** The text in a CSV, HTML, PDF or XLSX file, as far as the replays need it. */
export function textOf(name, bytes) {
  const plain = bytes.toString("latin1");
  if (/\.pdf$/i.test(name)) {
    // An agent's own PDF can embed fonts whose codes only a real reader understands.
    try {
      return execFileSync("pdftotext", ["-", "-"], { input: bytes, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] });
    } catch { /* Not installed or damaged. */ }
    let text = plain;
    for (const { index, 0: { length } } of plain.matchAll(/stream\r?\n/g)) {
      try { text += "\n" + inflateSync(bytes.subarray(index + length), { finishFlush: 2 }).toString("latin1"); } catch { /* It was not compressed. */ }
    }
    return text;
  }
  if (!/\.xlsx$/i.test(name)) return bytes.toString("utf8");
  let text = "";
  for (let at = plain.indexOf("PK\x01\x02"); at >= 0; at = plain.indexOf("PK\x01\x02", at + 4)) {
    const local = bytes.readUInt32LE(at + 42);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const data = bytes.subarray(start, start + bytes.readUInt32LE(at + 20));
    text += bytes.readUInt16LE(at + 10) ? inflateRawSync(data) : data;
  }
  return text;
}

const matches = (file, { ext }, { has, lacks = [] }) => file.name.toLowerCase().endsWith("." + ext) &&
  has.every(word => new RegExp(word, "i").test(file.text)) && !lacks.some(word => file.text.includes(word));

export const COUNTS = ["expected", "delivered", "localOnly", "missing", "correctVersion", "newInsteadOfVersion", "wrongDocument", "repeated",
  "linkedTwice", "unexpected", "linkKept", "linkMissing", "linkPublished"];

/** Why an attempt says nothing about the agent: a turn failed or a compaction was not confirmed. */
export function problem(scenario, turns) {
  for (const [index, { compact }] of scenario.turns.entries()) {
    const turn = turns[index];
    if (!turn) return `Turn ${index + 1} did not run.`;
    if (turn.error) return `Turn ${index + 1}: ${turn.error}`;
    if (compact && turn.compacted !== true) return `Turn ${index + 1}: the compaction was not confirmed.`;
  }
  return null;
}

/**
 * `turns` holds, for every turn of the scenario, the files in the order they appeared:
 * `{ kind: "page" | "file" | "link", name, text, document }`. `document` is the identity
 * the product gave a delivery. Legacy attachments without a fileId have one each.
 */
export function score(scenario, turns) {
  const counts = Object.fromEntries(COUNTS.map(name => [name, 0]));
  const owner = new Map(), known = new Map(), details = [];
  const names = files => files.map(file => `${file.kind}:${file.name}`);
  scenario.turns.forEach(({ expect, links = {} }, index) => {
    const files = turns[index]?.files ?? [];
    const used = new Set();
    for (const [doc, wanted] of Object.entries(expect)) {
      counts.expected++;
      const found = files.filter(file => matches(file, scenario.docs[doc], wanted));
      for (const file of found) used.add(file);
      const delivered = found.filter(file => file.kind !== "link");
      const linked = found.length > delivered.length;
      const results = [];
      if (!delivered.length) results.push(linked ? "localOnly" : "missing");
      else {
        counts.delivered++;
        counts.repeated += delivered.length - 1;
        if (linked) counts.linkedTwice++;
        // Every publication is checked, because one of several can still damage another document.
        const wrong = delivered.filter(file => (owner.get(file.document) ?? doc) !== doc);
        const right = delivered.filter(file => !wrong.includes(file));
        for (const _ of wrong) results.push("wrongDocument");
        const earlier = known.get(doc);
        if (right.length) results.push(!earlier ? "first" : right.some(file => earlier.has(file.document)) ? "correctVersion" : "newInsteadOfVersion");
        for (const { document } of right) {
          owner.set(document, doc);
          known.set(doc, (known.get(doc) ?? new Set()).add(document));
        }
      }
      for (const result of results) if (result !== "first") counts[result]++;
      details.push({ turn: index + 1, doc, results, names: names(found) });
    }
    for (const [doc, wanted] of Object.entries(links)) {
      const found = files.filter(file => matches(file, wanted, wanted));
      for (const file of found) used.add(file);
      const results = [found.some(file => file.kind === "link") ? "linkKept" : "linkMissing"];
      if (found.some(file => file.kind !== "link")) results.push("linkPublished");
      for (const result of results) counts[result]++;
      details.push({ turn: index + 1, doc, results, names: names(found) });
    }
    for (const file of files) {
      if (file.kind === "link" || used.has(file)) continue;
      counts.unexpected++;
      details.push({ turn: index + 1, doc: null, results: ["unexpected"], names: names([file]), ...(owner.has(file.document) && { revisionOf: owner.get(file.document) }) });
    }
  });
  const documents = new Set(turns.flatMap(turn => turn.files.filter(file => file.kind !== "link").map(file => file.document)));
  return { ...counts, documents: documents.size, expectedDocuments: Object.keys(scenario.docs).length, details };
}

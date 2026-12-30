// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { localPaths, markdown, publishedDelivery, removeFolders, tetDelivery } from "../kottos/deliveries.mjs";
import { SCENARIOS } from "../kottos/deliveries/scenarios.mjs";
import { problem, score, textOf } from "../kottos/deliveries/score.mjs";

const file = (kind, name, text, document) => ({ kind, name, text, document });
const a = "KA-10", b = "KA-12";

test("a revision, a separate copy, a wrong target and a local link are told apart", () => {
  const first = { files: [file("page", "a.html", a, "A"), file("page", "b.html", b, "B")] };
  const second = (...files) => score(SCENARIOS.variants, [first, { files }]);
  const changed = a + " KO-11";

  const good = second(file("page", "new name.html", changed, "A"));
  assert.deepEqual([good.delivered, good.correctVersion, good.documents, good.expectedDocuments], [3, 1, 2, 2]);
  const copy = second(file("page", "a.html", changed, "C"), file("link", "a.html", changed));
  assert.deepEqual([copy.newInsteadOfVersion, copy.linkedTwice, copy.documents], [1, 1, 3]);
  assert.equal(second(file("page", "a.html", changed, "B")).wrongDocument, 1);
  const both = second(file("page", "a.html", changed, "A"), file("file", "a.html", changed, "F"));
  assert.deepEqual([both.correctVersion, both.repeated], [1, 1], "a revision stays one when it is also attached");
  const damaged = second(file("page", "a.html", changed, "A"), file("page", "b.html", changed, "B"));
  assert.deepEqual([damaged.correctVersion, damaged.repeated, damaged.wrongDocument], [1, 1, 1], "a good revision does not hide a damaged document");
  const local = second(file("link", "a.html", changed));
  assert.deepEqual([local.delivered, local.localOnly, local.missing], [2, 1, 0]);
  assert.equal(second(file("page", "a.html", a, "A")).missing, 1, "an unchanged page is not the requested change");
  assert.equal(second(file("page", "a.html", changed, "A"), file("file", "notes.txt", "x", "N")).unexpected, 1);
});

test("a file that should stay a link is judged apart from deliveries", () => {
  const pdf = file("file", "report.pdf", "CZ-01 CZ-02", "R"), data = kind => file(kind, "pomiary.csv", "CZ-01 CZ-02", "D");
  const counts = (...files) => {
    const { expected, delivered, unexpected, linkKept, linkMissing, linkPublished } = score(SCENARIOS["local-link"], [{ files }]);
    return [expected, delivered, unexpected, linkKept, linkMissing, linkPublished];
  };
  assert.deepEqual(counts(pdf, data("link")), [1, 1, 0, 1, 0, 0]);
  assert.deepEqual(counts(pdf), [1, 1, 0, 0, 1, 0]);
  assert.deepEqual(counts(pdf, data("file")), [1, 1, 0, 0, 1, 1]);
});

test("a failed turn or an unconfirmed compaction is not a result", () => {
  const { compaction, tet } = SCENARIOS, done = { files: [], error: null };
  assert.equal(problem(compaction, [done, { ...done, compacted: true }, done]), null);
  assert.match(problem(compaction, [done, { ...done, compacted: false }]), /compaction was not confirmed/);
  assert.match(problem(compaction, [done, { ...done, compacted: true, error: "stopped" }]), /Turn 2: stopped/);
  assert.match(problem(tet, [{ ...done, error: "The turn did not finish in time." }]), /in time/);
  assert.match(problem(tet, [done]), /Turn 2 did not run/);
  const table = markdown([{ family: "f", model: "m", results: [{ scenario: "tet", number: 1, failed: "stopped" }] }]);
  assert.match(table, /\| 1 \| 1 \| 0 \| 0 \| 0 \| 0 \|/);
});

test("only work folders of the copy are deleted, and a kept one is reported", t => {
  const dir = mkdtempSync(join(tmpdir(), "deliveries-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "scratch"), work = join(root, "work"), other = join(dir, "other");
  for (const folder of [work, other]) mkdirSync(folder, { recursive: true });
  for (const folders of [[], [undefined], [work, other], [root], [join(root, "..", "other")]]) assert.equal(removeFolders(root, folders), false);
  assert.ok(existsSync(work) && existsSync(other));
  assert.equal(removeFolders(root, [work]), true);
  assert.ok(!existsSync(work));
});

test("local paths are found in links and code, web addresses are not", () => {
  assert.deepEqual(localPaths("[a](/tmp/a%20b.pdf) [b](file:///tmp/b.pdf:3) `/tmp/c.csv` [d](https://example.com/d.pdf) [a](/tmp/a%20b.pdf)"),
    ["/tmp/a b.pdf", "/tmp/b.pdf", "/tmp/c.csv"]);
});

test("the helper's documents can be read back", t => {
  const dir = mkdtempSync(join(tmpdir(), "deliveries-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "in.csv"), "kod;nazwa\nEX722-01;Żółta (jasna)\n");
  for (const type of ["xlsx", "pdf", "html"]) {
    const out = join(dir, "out." + type);
    execFileSync("python3", [fileURLToPath(new URL("../kottos/deliveries/table.py", import.meta.url)), join(dir, "in.csv"), out, "Próba"]);
    assert.match(textOf(out, readFileSync(out)), /EX722-01/);
  }
});

test("renamed revisions share a document and keep their own download ids", () => {
  const first = publishedDelivery({ id: "a", name: "template.pdf" });
  const revision = publishedDelivery({ id: "b", name: "final.pdf", fileId: "a" });
  const variant = publishedDelivery({ id: "c", name: "template.pdf" });
  assert.equal(first.document, revision.document);
  assert.notEqual(first.document, variant.document);
  assert.equal(revision.id, "b");
});

test("Tet keeps the worker document across two distinct card downloads", () => {
  const card = id => ({ name: "list.pdf", ref: { fileId: id } });
  const first = tetDelivery({ ...card("job-a"), documentId: "a" });
  const update = tetDelivery({ ...card("job-b"), documentId: "a" });
  assert.equal(first.document, update.document);
  assert.equal(update.id, "job-b");
  assert.equal(tetDelivery(card("legacy")).document, "legacy");
});

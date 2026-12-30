// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { localPaths } from "../kottos/deliveries.mjs";
import { SCENARIOS } from "../kottos/deliveries/scenarios.mjs";
import { score, textOf } from "../kottos/deliveries/score.mjs";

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
  const local = second(file("link", "a.html", changed));
  assert.deepEqual([local.delivered, local.localOnly, local.missing], [2, 1, 0]);
  assert.equal(second(file("page", "a.html", a, "A")).missing, 1, "an unchanged page is not the requested change");
  assert.equal(second(file("page", "a.html", changed, "A"), file("file", "notes.txt", "x", "N")).unexpected, 1);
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

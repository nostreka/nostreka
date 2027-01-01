// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { passageLine, passageOf, pdfPosition, readPreview } from "../client/view/file-passage.js";

test("a passage of a Word document is found despite its layout, in the section that matched", () => {
  const text = "Offer\nDelivery in 3 days.\n\nSawmill\nBeams\nC24\n\nDelivery in\u00AD 3 days. Ef\uFB01cient.\nEnd";
  const at = (quote, query, section) => passageLine(text, { quote, query, section });
  assert.equal(at("Delivery in 3 days.", "delivery"), 2);
  assert.equal(at("Delivery in 3 days. Efficient.", "efficient", "Sawmill"), 8);
  assert.equal(at("Beams C24 Delivery in 3 days.", "C24", "Sawmill"), 6);
  assert.equal(at("Beams C24 Delivery in 3 days.", "days beams", "Sawmill"), 8);
  assert.equal(at("Nothing like it", "nothing"), undefined);
});

test("only a match in the text has a place, and it names its version", () => {
  const hit = match => ({ hit: { revisionId: "v1", match } });
  assert.equal(passageOf(hit({ kind: "name", text: "offer.pdf" }), "offer"), undefined);
  assert.equal(passageOf({}, "offer"), undefined);
  const passage = passageOf(hit({ kind: "content", text: "the offer of the sawmill", page: 3 }), "sawmill offer");
  assert.equal(passage.revisionId, "v1");
  assert.equal(pdfPosition(passage), "page=3&search=sawmill%20offer&phrase=false&");
  assert.equal(pdfPosition({ ...passage, query: "Offer of" }), "page=3&search=Offer%20of&phrase=true&");
  const scan = passageOf(hit({ kind: "content", text: "date", page: 2, ocr: "uncertain" }), "date");
  assert.equal(scan.ocr, "uncertain");
  assert.equal(pdfPosition(scan), "page=2&");
  assert.equal(pdfPosition(), "");
});

test("opening a project scan from its parent uses the search revision even after a replacement", async () => {
  const file = { kind: "project", spaceId: "alfa", path: "pismo.pdf", revisionId: "new" };
  const passage = passageOf({ hit: { revisionId: "old", match: { kind: "content", page: 2, text: "Termin", ocr: "uncertain" } } }, "termin");
  const original = { revisionId: "old", base64: "b2xk" };
  const request = async (method, params) => {
    assert.equal(method, "projectDocuments");
    assert.deepEqual(params, { project: "alfa", name: "pismo.pdf", revisionId: "old" });
    return original;
  };
  assert.equal(await readPreview(request, file, passage), original);
  for (const revisionId of ["new", undefined]) {
    await assert.rejects(readPreview(async () => ({ revisionId, base64: "bmV3" }), file, passage), { status: 410 });
  }
  await assert.rejects(readPreview(request, file, { ...passage, revisionId: undefined }), { status: 410 });
});

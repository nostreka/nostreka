// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { recognizePages } from "../build/seszat/tet/file-ocr.mjs";
import { documentParts } from "../build/seszat/tet/file-text.mjs";

const { createCanvas, PDFDocument } = createRequire(new URL("../build/seszat/tet/", import.meta.url))("@napi-rs/canvas");

test("a sideways Polish photo with a blurred date is searchable but uncertain", async () => {
  const canvas = createCanvas(240, 1200), ctx = canvas.getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.translate(0, 1200);
  ctx.rotate(-Math.PI / 2);
  ctx.fillStyle = "black";
  ctx.font = "52px sans-serif";
  ctx.fillText("Termin rozprawy", 40, 130);
  ctx.filter = "blur(1.5px)";
  ctx.fillText("15.03.2027", 620, 130);
  const original = canvas.toBuffer("image/jpeg"), bytes = new Uint8Array(original);
  const pages = [{ text: "" }];
  await recognizePages(bytes, pages, "image");
  assert.match(pages[0].text, /Termin rozprawy/);
  assert.match(pages[0].text, /2027/);
  assert.equal(pages[0].ocr, "uncertain");
  assert.deepEqual(Buffer.from(bytes), original);
});

test("only the scanned page of a mixed PDF receives OCR text and confidence", async () => {
  const pdf = new PDFDocument();
  const first = pdf.beginPage(450, 120);
  first.font = "20px sans-serif";
  first.fillText("Umowa 123", 10, 40);
  pdf.endPage();
  const scan = createCanvas(900, 240), ctx = scan.getContext("2d");
  ctx.font = "40px sans-serif";
  ctx.fillText("Wniosek o płatność", 15, 140);
  pdf.beginPage(450, 120).drawImage(scan, 0, 0, 450, 120);
  pdf.endPage();
  const { parts, blank } = await documentParts({ name: "wniosek.pdf", base64: pdf.close().toString("base64") });
  assert.equal(blank, 0);
  assert.deepEqual(parts, [{ text: "Umowa 123", page: 1 }, { text: "Wniosek o płatność", page: 2, ocr: "recognized" }]);
});

test("unreadable or oversized images fail before OCR and existing text stays intact", async () => {
  const pages = [{ text: "" }];
  await assert.rejects(recognizePages(new Uint8Array([0]), pages, "image"));
  const png = createCanvas(1, 1).toBuffer("image/png");
  png.writeUInt32BE(10001, 16);
  png.writeUInt32BE(5000, 20);
  await assert.rejects(recognizePages(png, pages, "image"), /too large/);
  await assert.rejects(documentParts({ name: "large.png", base64: png.toString("base64") }), { status: 413 });
  assert.deepEqual(pages, [{ text: "" }]);
  const mixed = [{ text: "Umowa" }, { text: "" }];
  await recognizePages(new Uint8Array([0]), mixed, "pdf");
  assert.deepEqual(mixed, [{ text: "Umowa" }, { text: "" }]);
});

test("blank pages count towards the OCR limit, text pages do not", async () => {
  const pdf = new PDFDocument();
  const pages = [{ text: "Umowa" }];
  pdf.beginPage(200, 80).fillText("Umowa", 5, 20);
  pdf.endPage();
  for (let i = 0; i < 11; i++) {
    pdf.beginPage(30, 30);
    pdf.endPage();
    pages.push({ text: "" });
  }
  const scan = createCanvas(600, 160), ctx = scan.getContext("2d");
  ctx.font = "48px sans-serif";
  ctx.fillText("Termin 15 marca", 20, 90);
  for (let i = 0; i < 2; i++) {
    pdf.beginPage(300, 80).drawImage(scan, 0, 0, 300, 80);
    pdf.endPage();
    pages.push({ text: "" });
  }
  await recognizePages(pdf.close(), pages, "pdf");
  assert.deepEqual(pages[0], { text: "Umowa" });
  assert.deepEqual(pages[1], { text: "", empty: true });
  assert.deepEqual(pages.at(-2), { text: "Termin 15 marca", ocr: "uncertain" });
  assert.deepEqual(pages.at(-1), { text: "" });
});

test("a 24 MP phone photo is reduced for recognition", async () => {
  const canvas = createCanvas(4284, 5712), ctx = canvas.getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "black";
  ctx.font = "160px sans-serif";
  ctx.fillText("Termin rozprawy", 200, 500);
  const { parts } = await documentParts({ name: "photo.jpg", base64: canvas.toBuffer("image/jpeg").toString("base64") });
  assert.match(parts[0].text, /Termin rozprawy/);
});

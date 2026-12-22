// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileText } from "../build/seszat/tet/file-text.mjs";

const Zip = createRequire(new URL("../build/seszat/tet/", import.meta.url))("adm-zip");
const file = (name, bytes) => ({ name, mime: "", base64: Buffer.from(bytes).toString("base64") });

// The smallest PDF with one line of text on each page.
function pdf(...pages) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => 4 + i * 2 + " 0 R").join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...pages.flatMap((text, i) => {
      const draw = `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`;
      return [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
        `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`];
    })];
  let out = "%PDF-1.4\n";
  const at = objects.map((body, i) => { const start = out.length; out += `${i + 1} 0 obj\n${body}\nendobj\n`; return start; });
  const xref = out.length;
  return out + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + at.map(n => String(n).padStart(10, "0") + " 00000 n \n").join("") +
    `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
}

// Tet could not open a contract or a bill and sent every question about one to a helper.
test("Tet reads PDF, Word and older Polish text files and refuses what it cannot read", async () => {
  const contract = await fileText(file("umowa.pdf", pdf("Wypowiedzenie 30 dni", "Podpis")));
  assert.deepEqual([contract.pages, contract.text], [2, "[page 1]\nWypowiedzenie 30 dni\n[page 2]\nPodpis"]);
  assert.equal((await fileText(file("umowa.pdf", pdf("A", "B")), { from: 2 })).text, "[page 2]\nB");
  assert.match((await fileText(file("skan.pdf", pdf("", "")))).note, /scan/);
  const zip = new Zip();
  zip.addFile("word/document.xml", Buffer.from(`<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>Zażółć</w:t><w:tab/><w:t>gęślą</w:t></w:r></w:p>` +
    `<w:p><w:del><w:r><w:t>stare</w:t></w:r></w:del><w:r><w:t>jaźń</w:t></w:r></w:p></w:body></w:document>`));
  assert.equal((await fileText(file("pismo.docx", zip.toBuffer()))).text, "Zażółć\tgęślą\njaźń\n");
  assert.equal((await fileText(file("lista.txt", [0x9c, 0x77, 0x69, 0x65, 0x72, 0x6b]))).text, "świerk");
  const long = await fileText(file("ksiazka.txt", "wiersz\n".repeat(20000)));
  assert.ok(long.next > 1 && long.text.length <= 40000);
  // Nothing is cut without a way to read on, even on one very long line.
  const line = file("linia.txt", "a".repeat(90000));
  let read = "";
  for (let from = 1; from;) {
    const part = await fileText(line, { from });
    read += part.text;
    from = part.next;
  }
  assert.equal(read.length, 90000);
  await assert.rejects(fileText(file("zepsuty.pdf", "to nie jest pdf")), { status: 400 });
  await assert.rejects(fileText(file("zdjecie.png", "x")), { status: 400 });
});

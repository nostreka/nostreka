// SPDX-License-Identifier: MPL-2.0
import { deflateSync } from "node:zlib";

// The smallest PDF with one line of text on each page.
export function pdf(...pages) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => 4 + i * 2 + " 0 R").join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...pages.flatMap((text, i) => {
      const draw = `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`;
      return [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
        `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`];
    })];
  return assemble(objects);
}

// A white bitmap compressed to a few kilobytes even at full scan resolution.
export function scanPdf(width, height, broken = false) {
  const data = broken ? "broken" : deflateSync(Buffer.alloc(Math.ceil(width / 8) * height, 255)).toString("latin1");
  const draw = "q 300 0 0 200 0 0 cm /Scan Do Q";
  return Buffer.from(assemble([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /XObject << /Scan 4 0 R >> >> /Contents 5 0 R >>",
    `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray` +
      ` /BitsPerComponent ${broken ? 8 : 1} /Filter /${broken ? "DCTDecode" : "FlateDecode"} /Length ${data.length} >>\nstream\n${data}\nendstream`,
    `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`,
  ]), "latin1");
}

function assemble(objects) {
  let out = "%PDF-1.4\n";
  const at = objects.map((body, i) => { const start = out.length; out += `${i + 1} 0 obj\n${body}\nendobj\n`; return start; });
  const xref = out.length;
  return out + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + at.map(n => String(n).padStart(10, "0") + " 00000 n \n").join("") +
    `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
}

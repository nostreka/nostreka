#!/usr/bin/python3
# SPDX-License-Identifier: MPL-2.0
"""Writes a CSV as .xlsx, .pdf or .html, so a replay measures delivery and not typesetting."""
import csv, html, sys, zipfile

if len(sys.argv) != 4:
    sys.exit("Usage: make-table INPUT.csv OUTPUT.(xlsx|pdf|html) TITLE")
source, target, title = sys.argv[1:]
with open(source, newline="", encoding="utf-8-sig") as file:
    text = file.read()
rows = list(csv.reader(text.splitlines(), delimiter=";" if text.count(";") > text.count(",") else ","))
if target.endswith(".html"):
    body = "".join("<tr>" + "".join(f"<td>{html.escape(cell)}</td>" for cell in row) + "</tr>" for row in rows)
    page = f"""<!doctype html><html lang="pl"><meta charset="utf-8"><title>{html.escape(title)}</title><h1>{html.escape(title)}</h1>
<input placeholder="Szukaj" oninput="for(const r of document.querySelectorAll('tr'))r.hidden=!r.textContent.toLowerCase().includes(this.value.toLowerCase())">
<table>{body}</table></html>"""
    open(target, "w", encoding="utf-8").write(page)
elif target.endswith(".xlsx"):
    cells = "".join("<row>" + "".join(f'<c t="inlineStr"><is><t>{html.escape(cell)}</t></is></c>' for cell in row) + "</row>" for row in [[title], *rows])
    office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    package = "http://schemas.openxmlformats.org/package/2006"
    kind = "application/vnd.openxmlformats-officedocument.spreadsheetml"
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as book:
        book.writestr("[Content_Types].xml", f'<Types xmlns="{package}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="{kind}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="{kind}.worksheet+xml"/></Types>')
        book.writestr("_rels/.rels", f'<Relationships xmlns="{package}/relationships"><Relationship Id="r1" Type="{office}/officeDocument" Target="xl/workbook.xml"/></Relationships>')
        book.writestr("xl/workbook.xml", f'<workbook xmlns="{main}" xmlns:r="{office}"><sheets><sheet name="Dane" sheetId="1" r:id="r1"/></sheets></workbook>')
        book.writestr("xl/_rels/workbook.xml.rels", f'<Relationships xmlns="{package}/relationships"><Relationship Id="r1" Type="{office}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
        book.writestr("xl/worksheets/sheet1.xml", f'<worksheet xmlns="{main}"><sheetData>{cells}</sheetData></worksheet>')
elif target.endswith(".pdf"):
    # Polish letters and the degree sign take the codes from 128 up, named in the font's encoding below.
    letters = dict(zip("ąćęłńóśźżĄĆĘŁŃÓŚŹŻ°", range(128, 147)))
    names = "aogonek cacute eogonek lslash nacute oacute sacute zacute zdotaccent Aogonek Cacute Eogonek Lslash Nacute Oacute Sacute Zacute Zdotaccent degree"
    def plain(value):
        value = value.replace("–", "-").replace("—", "-").replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        return "".join(f"\\{letters[char]:03o}" if char in letters else char if char.isascii() else "?" for char in value)
    lines = [title, *("   ".join(row) for row in rows)][:55]
    content = "BT /F1 11 Tf 40 800 Td 14 TL " + " ".join(f"({plain(line)}) Tj T*" for line in lines) + " ET"
    objects = ["<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Kids[3 0 R]/Count 1>>",
        "<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
        f"<</Length {len(content)}>>\nstream\n{content}\nendstream", "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[128 " + "".join("/" + name for name in names.split()) + "]>>>>"]
    out, offsets = "%PDF-1.4\n", []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n{body}\nendobj\n"
    start = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n" + "".join(f"{offset:010} 00000 n \n" for offset in offsets)
    out += f"trailer<</Size {len(objects) + 1}/Root 1 0 R>>\nstartxref\n{start}\n%%EOF\n"
    open(target, "w", encoding="ascii").write(out)
else:
    sys.exit("Choose .xlsx, .pdf or .html.")

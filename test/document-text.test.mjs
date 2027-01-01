// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { serveStorage, storageClient } from "../build/seszat/shared/storage-protocol.mjs";
import { createStorageStore } from "../build/seszat/storage/store.mjs";
import { createCatalog } from "../build/seszat/tet/catalog.mjs";
import { createDeliveries } from "../build/seszat/tet/deliveries.mjs";
import { createDocumentText } from "../build/seszat/tet/document-text.mjs";
import { readFolderFile } from "../build/seszat/tet/file-search-folders.mjs";
import { createFileSearch } from "../build/seszat/tet/file-search.mjs";
import { documentParts, fileText } from "../build/seszat/tet/file-text.mjs";
import { createLibrary } from "../build/seszat/tet/library.mjs";
import { pdf, scanPdf } from "./fixtures/pdf.mjs";

const Zip = createRequire(new URL("../build/seszat/tet/", import.meta.url))("adm-zip");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const pdfMime = "application/pdf";

function docx(...paragraphs) {
  const zip = new Zip();
  const styles = [["Nagwek1", "heading 1"], ["Tytul", "Title"], ["Wlasny", "Paragraf", `<w:basedOn w:val="Nagwek1"/>`], ["Poziom", "Poziom", `<w:pPr><w:outlineLvl w:val="1"/></w:pPr>`]];
  zip.addFile("word/styles.xml", Buffer.from(`<w:styles xmlns:w="w">${styles.map(([id, name, more = ""]) =>
    `<w:style w:styleId="${id}"><w:name w:val="${name}"/>${more}</w:style>`).join("")}</w:styles>`));
  zip.addFile("word/document.xml", Buffer.from(`<w:document xmlns:w="w"><w:body>${paragraphs.map(([text, style]) =>
    `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r><w:t>${text}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`));
  return zip.toBuffer();
}

async function world(t, { cloud = new Set(), remote = false } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nostreka-document-text-"));
  for (const name of ["Library", "tet", "Files"]) fs.mkdirSync(join(dir, name));
  const isDataless = path => cloud.has(path.split("/").at(-1));
  const db = new DatabaseSync(join(dir, "tet/tet.sqlite"));
  const w = { db, dir, hidden: new Set(), reads: [], away: false };
  let client;
  if (remote) {
    const store = createStorageStore({ home: join(dir, "host"), hostId: "nas", storageRoots: [{ id: "files", path: join(dir, "Files") }], isDataless });
    t.after(() => store.close());
    const [host, device] = [{ active: true }, { active: true }];
    const link = (from, to) => { from.send = async msg => { setImmediate(() => to.onmessage?.(JSON.parse(JSON.stringify(msg)))); }; };
    link(host, device); link(device, host);
    serveStorage(host, store, { hostId: "nas" });
    client = storageClient(device);
  }
  w.storage = { has: () => true, hasRoot: () => true, call: async (_, run) => {
    if (w.away || !client) throw Object.assign(new Error("offline"), { status: 503 });
    return run({ ...client, read: (space, path, options, signal) => { w.reads.push(options); return client.read(space, path, options, signal); } });
  } };
  w.lib = createLibrary(db, ref => ref, { storage: { tetDir: join(dir, "tet"), localHostId: "home", nostrekaHome: null, seszatHome: null, isDataless,
    remoteHosts: w.storage, libraryRoots: [{ id: "library", path: join(dir, "Library"), stagingDir: join(dir, "staging") }] } });
  w.space = w.lib.space("personal");
  if (remote) {
    db.prepare("UPDATE lib_spaces SET storageHostId='nas', storageRootId='files' WHERE id='personal'").run();
    w.space = w.lib.space("personal");
  }
  w.folder = remote ? join(dir, "Files", w.space.folderName) : join(dir, "tet/spaces", w.space.folderName);
  fs.mkdirSync(w.folder, { recursive: true });
  w.deliveries = createDeliveries(db, { rootId: "library", lib: w.lib, storage: w.storage, resolve: (_, space) => w.lib.space(space ?? "personal") });
  w.catalog = createCatalog(w.lib, new Map(), new Map(), () => null, w.deliveries.bytes);
  w.opened = [];
  w.start = () => {
    w.text = createDocumentText(join(dir, "tet/document-text.sqlite"), db, { lib: w.lib, storage: w.storage, delayMs: 0,
      openItem: ({ spaceId, id, revisionId }) => { w.opened.push(revisionId); return w.catalog.document(spaceId, id, revisionId); } });
    w.search = createFileSearch(db, { lib: w.lib, readers: new Map(), storage: w.storage, deliveries: w.deliveries, contact: () => false, documentText: w.text });
  };
  w.start();
  t.after(async () => { await w.text.close(); w.lib.spaceFiles.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  w.find = (query, params, spaces = [w.space]) => w.search(() => ({ reader: "personal", spaces: spaces.filter(row => !w.hidden.has(row.id)), visible: () => true }), { query, ...params }, t.signal);
  w.settled = async (query, params, spaces) => {
    w.text.wake();
    for (let i = 0; i < 1000; i++) {
      const page = await w.find(query, params, spaces);
      if (!page.content.pending) return page;
      await delay(10);
    }
    assert.fail("The index did not finish.");
  };
  w.put = (name, bytes) => { fs.mkdirSync(join(w.folder, name, ".."), { recursive: true }); fs.writeFileSync(join(w.folder, name), bytes); };
  w.send = async (operationId, name, bytes, params) => {
    bytes = Buffer.from(bytes);
    const call = (op, p) => w.deliveries.call({ op, environmentId: "laptop", threadId: "talk", operationId, ...p });
    await call("begin", { name, mime: pdfMime, size: bytes.length, sha256: sha(bytes), ...params });
    await call("chunk", { offset: 0, base64: bytes.toString("base64") });
    const answer = await call("commit");
    assert.equal(answer.state, "confirmed");
    return answer;
  };
  w.rows = () => { using index = new DatabaseSync(join(dir, "tet/document-text.sqlite"), { readOnly: true }); return index.prepare("SELECT text FROM parts ORDER BY rowid").all().map(row => row.text); };
  return w;
}
const matches = page => page.items.map(row => [row.name, row.match.kind, row.match.page ?? row.match.section]);
const until = async check => { for (let i = 0; i < 1000; i++) { if (await check()) return; await delay(10); } assert.fail("Timed out."); };

test("Word headings from built-in, inherited and outline styles split a document into sections", async () => {
  const file = { name: "umowa.docx", base64: docx(["Wstep"], ["Umowa", "Tytul"], ["Strony"], ["Kary", "Wlasny"], ["Dziesiec procent"], ["Termin", "Poziom"], ["Maj"]).toString("base64") };
  const all = await fileText(file);
  assert.equal(all.text, "Wstep\n[section: Umowa]\nUmowa\nStrony\n[section: Kary]\nKary\nDziesiec procent\n[section: Termin]\nTermin\nMaj\n");
  assert.equal((await fileText(file, { from: 3 })).text.split("\n")[0], "[section: Kary]");
});

test("a quotation leads to the right page of the right version despite a similar name", async t => {
  const w = await world(t);
  const one = await w.send("deliver-1", "Oferta.pdf", pdf("Wstep", "Belka 80 zl"));
  const two = await w.send("deliver-2", "Oferta.pdf", pdf("Wstep", "Zakres", "Belka 95 zl"), { itemId: one.fileRef.itemId, baseRevisionId: one.fileRef.revisionId });
  await w.send("deliver-3", "Oferta kopia.pdf", pdf("Dach 95 zl i belka"));
  const old = await w.settled("belka 80 zl");
  assert.deepEqual(matches(old), [["Oferta.pdf", "content", 2]]);
  assert.equal(old.items[0].revisionId, one.fileRef.revisionId);
  assert.equal(old.items[0].fileRef.currentRevisionId, two.fileRef.revisionId);
  assert.deepEqual([old.incomplete, old.content], [false, { files: 3, searched: 3 }]);
  const current = await w.find("BELKA  95 zl");
  assert.deepEqual(new Set(matches(current).map(String)), new Set(["Oferta.pdf,content,3", "Oferta kopia.pdf,content,1"]));
  const { match, itemId, revisionId } = current.items.find(row => row.name === "Oferta.pdf");
  assert.equal(revisionId, two.fileRef.revisionId);
  const read = await fileText(await w.catalog.document("personal", itemId, revisionId), { from: match.from });
  assert.equal(read.text, "[page 3]\nBelka 95 zl");
  // One match per document across pages of results.
  const first = await w.find("belka", { limit: 1 }), second = await w.find("belka", { limit: 1, offset: first.nextOffset });
  assert.notEqual(first.items[0].itemId, second.items[0].itemId);
  assert.equal(second.nextOffset, null);
  assert.deepEqual(matches(await w.find("oferta")).map(row => row[1]), ["name", "name"]);
});

test("deleting, restoring and hiding a document governs its text", async t => {
  const w = await world(t);
  const sent = await w.send("deliver-1", "Pismo.pdf", pdf("Tajne haslo"));
  assert.equal((await w.settled("tajne haslo")).items.length, 1);
  w.hidden.add("personal");
  assert.deepEqual(await w.find("tajne haslo"), { items: [], nextOffset: null, incomplete: false, gaps: [], content: { files: 0, searched: 0 } });
  w.hidden.clear();
  const { itemId: id, revisionId } = sent.fileRef;
  w.deliveries.trash.remove("personal", { id, revisionId });
  const gone = await w.find("tajne haslo");
  assert.deepEqual([gone.items, gone.content], [[], { files: 0, searched: 0 }]);
  w.text.wake();
  await until(() => !w.rows().length);
  w.deliveries.trash.restore("personal", { id });
  assert.equal((await w.find("tajne haslo")).incomplete, true);
  assert.equal((await w.settled("tajne haslo")).items.length, 1);
});

for (const remote of [false, true]) test(`files in a folder on ${remote ? "another" : "this"} computer follow changes, and what cannot be searched is counted`, async t => {
  const cloud = new Set(["chmura.pdf"]), w = await world(t, { cloud, remote });
  w.put("Budowa/oferta.pdf", pdf("Wstep", "Krokwie 7x14"));
  w.put("umowa.docx", docx(["Umowa", "Tytul"], ["Strony"], ["Kary umowne", "Nagwek1"], ["Dziesiec procent ceny"]));
  w.put("skan.pdf", pdf("", ""));
  w.put("zepsuty.pdf", "to nie jest pdf");
  w.put("chmura.pdf", pdf("Krokwie 7x14 w chmurze"));
  w.put("wielki.pdf", "");
  fs.truncateSync(join(w.folder, "wielki.pdf"), 21 * 1024 * 1024);
  const page = await w.settled("krokwie 7x14");
  assert.deepEqual(matches(page), [["oferta.pdf", "content", 2]]);
  assert.deepEqual(page.content, { files: 6, searched: 2, withoutText: 1, blankPages: 2, unreadable: 1, cloudOnly: 1, tooLarge: 1 });
  assert.deepEqual([page.incomplete, page.gaps], [true, [{ spaceId: "personal", source: "content" }]]);
  assert.deepEqual(matches(await w.find("strony kary")), []);
  assert.deepEqual(matches(await w.find("procent dziesiec")), [["umowa.docx", "content", "Kary umowne"]]);
  assert.deepEqual((await w.find("krokwie", { path: "Budowa" })).content, { files: 1, searched: 1 });
  assert.equal((await w.find("7x")).content.queryTooShort, 2);
  if (remote) assert.ok(w.reads.length && w.reads.every(options => options.allowHydrate === false));
  // The reported revision opens.
  const [item] = page.items;
  const opened = await readFolderFile(w.lib, w.storage, w.space, item, t.signal);
  assert.equal(opened.revisionId, item.revisionId);

  w.put("Budowa/oferta.pdf", pdf("Wstep", "Zakres", "Krokwie 8x16"));
  assert.deepEqual((await w.find("krokwie 7x14")).items, []);
  assert.deepEqual(matches(await w.settled("krokwie 8x16")), [["oferta.pdf", "content", 3]]);
  cloud.add("oferta.pdf");
  assert.deepEqual((await w.find("krokwie 8x16")).items, []);
  cloud.delete("oferta.pdf");
  fs.rmSync(join(w.folder, "Budowa/oferta.pdf"));
  assert.deepEqual((await w.find("krokwie 8x16")).items, []);
  w.text.wake();
  await until(() => !w.rows().some(text => text.includes("Krokwie")));
  if (remote) {
    w.away = true;
    const offline = await w.find("procent");
    assert.deepEqual([offline.items, offline.incomplete], [[], true]);
    w.text.wake();
    await delay(50);
    w.away = false;
    // What was read stays through an outage.
    assert.equal((await w.find("procent")).items.length, 1);
  }
});

for (const remote of [false, true]) test(`a file just placed in a folder on ${remote ? "another" : "this"} computer is read once and found after one pass`, async t => {
  const w = await world(t, { remote });
  await w.text.close();
  let reads = 0;
  const { read } = w.lib.spaceFiles;
  w.lib.spaceFiles.read = (...args) => { reads++; return read(...args); };
  w.put("nowy.pdf", pdf("Wstep", "Krokwie 7x14"));
  w.start();
  w.text.wake();
  await until(() => w.rows().length === 2);
  const page = await w.find("krokwie 7x14");
  assert.deepEqual([matches(page), page.content], [[["nowy.pdf", "content", 2]], { files: 1, searched: 1 }]);
  w.text.wake();
  await delay(300);
  assert.equal(remote ? w.reads.length : reads, 1);
});

test("indexing continues after a restart without reading finished documents again", async t => {
  const w = await world(t);
  for (let i = 0; i < 6; i++) await w.send("deliver-" + i, `Plik ${i}.pdf`, pdf("Strona numer " + i));
  w.text.wake();
  await until(() => w.rows().length >= 2);
  await w.text.close();
  const done = w.rows().length;
  assert.ok(done < 6);
  w.opened = [];
  w.start();
  assert.equal((await w.settled("strona numer")).items.length, 6);
  assert.equal(w.opened.length, 6 - done);
  // A damaged index is only a cache.
  await w.text.close();
  fs.writeFileSync(join(w.dir, "tet/document-text.sqlite"), "damaged".repeat(1000));
  w.start();
  assert.equal((await w.settled("strona numer 5")).items.length, 1);
});

test("completed blank scans do not hide real gaps in OCR coverage", async t => {
  const w = await world(t);
  const { createCanvas } = createRequire(new URL("../build/seszat/tet/", import.meta.url))("@napi-rs/canvas");
  w.put("photo.png", createCanvas(320, 240).toBuffer("image/png"));
  w.put("letter.pdf", pdf("Umowa", ""));
  const complete = await w.settled("umowa");
  assert.deepEqual(complete.content, { files: 2, searched: 1, withoutText: 1, blankPages: 2 });
  assert.deepEqual([complete.incomplete, complete.gaps], [false, []]);
  w.put("long.pdf", pdf("Umowa", ...Array(13).fill("")));
  const partial = await w.settled("umowa");
  assert.equal(partial.items.length, 2);
  assert.deepEqual([partial.incomplete, partial.gaps], [true, [{ spaceId: "personal", source: "content" }]]);
  const oversized = createCanvas(1, 1).toBuffer("image/png");
  oversized.writeUInt32BE(10001, 16);
  oversized.writeUInt32BE(5000, 20);
  w.put("large.png", oversized);
  assert.equal((await w.settled("umowa")).content.tooLarge, 1);
});

for (const [label, bytes, unread] of [
  ["a white scan", scanPdf(256, 256), 0],
  ["an oversized scan", scanPdf(7016, 9921), 1],
  ["an undecodable JPEG", scanPdf(256, 256, true), 1],
]) test(`OCR coverage for ${label} inside a PDF`, async t => {
  const w = await world(t);
  const name = "scan.pdf";
  const result = await documentParts({ name, base64: bytes.toString("base64") });
  assert.equal(result.blank, 1);
  assert.equal(result.unread, unread);
  w.put(name, bytes);
  const page = await w.settled("umowa");
  assert.equal(page.incomplete, !!unread);
  assert.deepEqual(page.gaps, unread ? [{ spaceId: "personal", source: "content" }] : []);
});

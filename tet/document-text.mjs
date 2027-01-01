// SPDX-License-Identifier: MPL-2.0
// The text of PDF, image and Word documents by exact version, so that a search can name the page or section. It lives in a
// file of its own that can be built again at any time and that no backup carries. A search asks only about versions
// it has just listed and may show, so text of a changed, deleted or hidden document never answers.
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { documentParts, kindOf } from "./file-text.mjs";
import { readFolderFile, searchFolders } from "./file-search-folders.mjs";
import { MAX_INLINE_READ_BYTES } from "./space-files.mjs";

// Raise it when unchanged documents have to be read again.
const FORMAT = 3;
// Parts of one document have consecutive row IDs, so they can be found and removed without an index of their own.
const SPAN = 1_000_000;
const RETRY_MS = 10 * 60_000;

// Line breaks, ligatures and soft hyphens of the layout must not hide a quotation.
const flat = text => text.normalize("NFKC").replaceAll("\u00AD", "").replace(/\s+/g, " ").trim();
const quote = text => `"${text.replaceAll('"', '""')}"`;
const long = text => [...text].length >= 3;
const readable = file => ["pdf", "docx", "image"].includes(kindOf(file));

// The item ID survives a rename. Before a file has one, its path stands for it.
export const folderKey = (spaceId, { itemId, path }) => JSON.stringify([spaceId, itemId ?? path]);

export function removeDocumentText(path) {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
}

function open(path) {
  const index = new DatabaseSync(path);
  try {
    index.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON");
    if (index.prepare("PRAGMA user_version").get().user_version !== FORMAT) index.exec(`BEGIN;
      DROP TABLE IF EXISTS documents; DROP TABLE IF EXISTS parts;
      CREATE TABLE documents (id INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, spaceId TEXT, revisionId TEXT NOT NULL,
        state TEXT NOT NULL, blankPages INTEGER NOT NULL, ocrPages INTEGER NOT NULL);
      CREATE VIRTUAL TABLE parts USING fts5(text, page UNINDEXED, section UNINDEXED, ocr UNINDEXED, tokenize='trigram');
      PRAGMA user_version=${FORMAT}; COMMIT`);
    return index;
  } catch (error) { index.close(); throw error; }
}

// `openItem(item)` returns a saved or delivered version with its bytes in `base64`.
export function createDocumentText(path, db, { lib, storage, openItem, delayMs = 2000 }) {
  const sql = db.createTagStore();
  let index;
  try { index = open(path); } catch {
    removeDocumentText(path);
    index = open(path);
  }
  const text = index.createTagStore();
  index.function("lower_text", { deterministic: true }, value => value.toLowerCase());
  const stopping = new AbortController(), { signal } = stopping;
  let timer, due = Infinity, running, again = false;

  function atomic(run) {
    index.exec("BEGIN IMMEDIATE");
    try { run(); index.exec("COMMIT"); } catch (error) { index.exec("ROLLBACK"); throw error; }
  }

  function drop({ id }) {
    text.run`DELETE FROM parts WHERE rowid BETWEEN ${id * SPAN} AND ${id * SPAN + SPAN - 1}`;
    text.run`DELETE FROM documents WHERE id=${id}`;
  }

  function save({ key, spaceId = null, revisionId }, state, { parts = [], blank = 0 } = {}) {
    atomic(() => {
      const old = text.get`SELECT id FROM documents WHERE key=${key}`;
      if (old) drop(old);
      const { lastInsertRowid } = text.run`INSERT INTO documents(key, spaceId, revisionId, state, blankPages, ocrPages)
        VALUES (${key}, ${spaceId}, ${revisionId}, ${state}, ${blank}, ${new Set(parts.filter(part => part.ocr).map(part => part.page)).size})`;
      parts.forEach((part, i) => text.run`INSERT INTO parts(rowid, text, page, section, ocr)
        VALUES (${Number(lastInsertRowid) * SPAN + i + 1}, ${flat(part.text)}, ${part.page ?? null}, ${part.section ?? null}, ${part.ocr ?? null})`);
    });
  }

  // Returns false when the bytes are out of reach for now.
  async function read(document, size, load) {
    if (text.get`SELECT 1 FROM documents WHERE key=${document.key} AND revisionId=${document.revisionId}`) return true;
    if (size > MAX_INLINE_READ_BYTES) return save(document, "tooLarge"), true;
    let file;
    try { file = await load(); } catch (error) {
      signal.throwIfAborted();
      if (error.status !== 413) return false;
      return save(document, "tooLarge"), true;
    }
    // Reading a file in a folder can give it its first lasting IDs. The next search asks by those.
    document.revisionId = file.revisionId ?? document.revisionId;
    if (document.spaceId && file.itemId) document.key = folderKey(document.spaceId, file);
    try {
      const found = await documentParts(file, { signal });
      const state = found.parts.length ? (found.unread ? "partial" : "searched") : (found.unread ? "unreadable" : "withoutText");
      save(document, state, found);
    } catch (error) {
      signal.throwIfAborted();
      if (![400, 413].includes(error.status)) throw error;
      save(document, error.status === 413 ? "tooLarge" : "unreadable");
    }
    return true;
  }

  // One document at a time, each in its own limited thread. What is done stays done when the home restarts.
  async function pass() {
    let complete = true;
    const versions = sql.all`SELECT revisionId, id, spaceId, data->>'name' name, data->>'mime' mime, data->>'size' size
      FROM lib_revisions WHERE spaceId IS NOT NULL ORDER BY seq DESC`.filter(readable);
    const migrated = new Set(lib.spaceFiles?.enabled ? sql.all`SELECT itemId FROM lib_file_migrations WHERE status='done'`.map(row => row.itemId) : []);
    const current = new Set(versions.map(row => row.revisionId));
    const spaces = lib.allSpaces();
    const known = new Set(spaces.map(space => space.id));
    for (const row of text.all`SELECT id, key, spaceId FROM documents`) {
      if (row.spaceId === null ? !current.has(row.key) : !known.has(row.spaceId)) atomic(() => drop(row));
    }
    for (const { revisionId, id, spaceId, size } of versions) {
      signal.throwIfAborted();
      const there = () => sql.get`SELECT 1 FROM lib_revisions WHERE revisionId=${revisionId} AND spaceId IS NOT NULL`;
      if (migrated.has(id) || !there()) continue;
      // The answer about a version keeps its own ID.
      complete = await read({ key: revisionId, revisionId }, size, async () => {
        const { name, mime, base64 } = await openItem({ spaceId, id, revisionId });
        return { name, mime, base64 };
      }) && complete;
    }
    if (!lib.spaceFiles?.enabled) return complete;
    for (const space of spaces) {
      const { entries, incomplete } = await searchFolders(lib, storage, space, "", signal);
      const files = entries.filter(entry => entry.kind !== "directory" && !entry.dataless && readable(entry));
      if (incomplete) complete = false;
      else {
        const listed = new Set(files.map(entry => folderKey(space.id, entry)));
        for (const row of text.all`SELECT id, key FROM documents WHERE spaceId=${space.id}`) if (!listed.has(row.key)) atomic(() => drop(row));
      }
      for (const entry of files) {
        signal.throwIfAborted();
        complete = await read({ key: folderKey(space.id, entry), spaceId: space.id, revisionId: entry.revisionId }, entry.size,
          async () => readFolderFile(lib, storage, space, { path: entry.path, itemId: entry.itemId }, signal)) && complete;
      }
    }
    return complete;
  }

  function wake(delay = delayMs) {
    again = true;
    // Asking again never puts off a pass that is already due.
    if (running || signal.aborted || due <= Date.now() + delay) return;
    clearTimeout(timer);
    due = Date.now() + delay;
    timer = setTimeout(() => {
      again = false;
      due = Infinity;
      running = pass().catch(error => {
        if (!signal.aborted) console.warn("Document text is behind: " + (error.status ?? error.code ?? error.name));
        return false;
      }).then(complete => {
        running = null;
        if (again) wake();
        else if (!complete) wake(RETRY_MS);
      });
    }, delay).unref();
  }

  // Matches a quotation, or all words of the query on one page or in one section. Null when the query is too short.
  function search(query) {
    const phrase = flat(query).toLowerCase();
    const words = [...new Set(phrase.split(" "))], terms = words.filter(long);
    const hits = new Map();
    const collect = rows => { for (const { at } of rows) { const id = Math.floor(at / SPAN); if (!hits.has(id)) hits.set(id, at); } };
    if (long(phrase)) collect(index.prepare(`SELECT min(rowid) at FROM parts WHERE parts MATCH ? GROUP BY rowid/${SPAN}`).all(quote(phrase)));
    if (terms.length && words.length > 1) {
      const short = words.filter(word => !long(word));
      collect(index.prepare(`SELECT min(rowid) at FROM parts WHERE parts MATCH ?${" AND instr(lower_text(text), ?)".repeat(short.length)}
        GROUP BY rowid/${SPAN}`).all(terms.map(quote).join(" AND "), ...short));
    }
    return {
      find(key, revisionId, size) {
        const row = text.get`SELECT id, state, blankPages, ocrPages FROM documents WHERE key=${key} AND revisionId=${revisionId}`;
        if (!row) return { state: size > MAX_INLINE_READ_BYTES ? "tooLarge" : "pending" };
        const partial = row.state === "partial";
        if ((row.state === "searched" || partial) && !long(phrase)) return { state: "queryTooShort" };
        return { state: partial ? "searched" : row.state, partial, blankPages: row.blankPages, ocrPages: row.ocrPages, at: hits.get(row.id) };
      },
      show(at) {
        const { text: body, page, section, ocr } = text.get`SELECT text, page, section, ocr FROM parts WHERE rowid=${at}`;
        const lower = body.toLowerCase(), exact = lower.indexOf(phrase);
        const start = Math.max(0, (exact < 0 ? lower.indexOf(terms[0]) : exact) - 60);
        return { kind: "content", text: body.slice(start, start + phrase.length + 140), ...(page && { page }), ...(ocr && { ocr }), ...(section && { section }), from: at % SPAN };
      },
    };
  }

  return { wake, search, async close() {
    stopping.abort();
    clearTimeout(timer);
    await running;
    index.close();
  } };
}

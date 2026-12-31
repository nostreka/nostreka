// SPDX-License-Identifier: MPL-2.0
import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import defaultFs from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { legacyRef } from "../shared/file-ref.mjs";
import { createFileLinks } from "./file-links.mjs";
import { createBackupPoints, quickXor } from "./backup-points.mjs";
import { createLibraryFiles } from "./library-files.mjs";
import { moveToSystemTrash } from "./system-trash.mjs";

export const MAX_TEXT_BYTES = 10 * 1024 * 1024;
export const MAX_INLINE_READ_BYTES = 20 * 1024 * 1024;
export const MAX_CHANGE_FEED_TEXT_BYTES = 16 * 1024 * 1024;
export const MAX_PATCH_CHUNK_BYTES = 64 * 1024 * 1024;
export const UNDO_MIN_KEEP = 20;
export const UNDO_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;
const SF_DATALESS = 0x40000000n;
const MAX_DATALESS_CACHE = 20_000;
const MAX_NESTED_FOLDERS = 500;
const MAX_NESTED_FILES = 3000;

function fail(status, message, extra) {
  return Object.assign(new Error(message), { status, ...extra });
}

function check(ok, status = 400, message = "Invalid file request.", extra) {
  if (!ok) throw fail(status, message, extra);
}

const fold = text => text.normalize("NFD").toLowerCase().replace(/\p{M}/gu, "").replaceAll("ł", "l");

const MIME_BY_EXT = new Map([
  [".md", "text/markdown"],
  [".markdown", "text/markdown"],
  [".txt", "text/plain"],
  [".html", "text/html"],
  [".htm", "text/html"],
  [".css", "text/css"],
  [".js", "text/javascript"],
  [".mjs", "text/javascript"],
  [".cjs", "text/javascript"],
  [".ts", "text/plain"],
  [".tsx", "text/plain"],
  [".jsx", "text/plain"],
  [".json", "application/json"],
  [".yaml", "text/yaml"],
  [".yml", "text/yaml"],
  [".toml", "text/plain"],
  [".xml", "application/xml"],
  [".csv", "text/csv"],
  [".tsv", "text/tab-separated-values"],
  [".svg", "image/svg+xml"],
  [".sh", "text/plain"],
  [".py", "text/plain"],
  [".rs", "text/plain"],
  [".go", "text/plain"],
  [".sql", "text/plain"],
  [".ini", "text/plain"],
  [".conf", "text/plain"],
  [".log", "text/plain"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".heic", "image/heic"],
  [".bmp", "image/bmp"],
  [".ico", "image/x-icon"],
  [".pdf", "application/pdf"],
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".m4a", "audio/mp4"],
  [".ogg", "audio/ogg"],
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
  [".webm", "video/webm"],
  [".zip", "application/zip"],
  [".tar", "application/x-tar"],
  [".gz", "application/gzip"],
]);

const NOTE_TEXT_EXTS = new Set([".md", ".markdown", ".txt"]);

export function mimeForPath(relPath) {
  return MIME_BY_EXT.get(extname(relPath).toLowerCase()) ?? "application/octet-stream";
}

export function isTextMime(mime) {
  return /^(text\/|application\/(json|xml|javascript)\b)/i.test(mime ?? "");
}

function isText(bytes, mime) {
  return isTextMime(mime) && isUtf8(bytes) && !bytes.includes(0);
}

export function isSearchableText(relPath, mime = mimeForPath(relPath)) {
  return isTextMime(mime);
}

const RESERVED_BASE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const FORBIDDEN_CHARS = /[<>:"/\\|?*\x00-\x1f\x7f]/;

export function isIgnoredName(name) {
  if (!name) return true;
  const lower = name.toLowerCase();
  return name === ".DS_Store" || lower === "thumbs.db" || lower === "desktop.ini" ||
    name.startsWith("~$") || lower.endsWith(".partial") || name.startsWith(".nostreka-tmp-");
}

export function isConflictName(name) {
  return typeof name === "string" && /-safeBackup-/i.test(name);
}

export function validateSegment(segment, { forWrite = false } = {}) {
  check(typeof segment === "string" && segment.length > 0, 400, "Invalid path segment.");
  check(!segment.includes("\0") && !segment.includes("/") && !segment.includes("\\"), 400, "Invalid path segment.");
  check(segment !== "." && segment !== "..", 400, "Path traversal is not allowed.");
  const canonical = segment.normalize("NFC");
  check(Buffer.byteLength(canonical, "utf8") <= 255 && canonical.length <= 255, 400, "Filename is too long.");
  if (!forWrite) return canonical;
  check(canonical === canonical.trim() && !canonical.endsWith("."), 400,
    "Filename cannot start or end with spaces or end with a dot.");
  check(!FORBIDDEN_CHARS.test(canonical), 400, "Filename contains characters unsupported by cross-platform storage.");
  const base = canonical.split(".")[0];
  check(!RESERVED_BASE.test(canonical) && !RESERVED_BASE.test(base), 400, "Filename uses a reserved system name.");
  check(!/_vti_/i.test(canonical) && canonical.toLowerCase() !== ".lock", 400, "Filename uses a reserved cloud name.");
  check(!isIgnoredName(canonical) && !isConflictName(canonical), 400, "Filename uses a reserved temporary or conflict pattern.");
  return canonical;
}

export function normalizeRelPath(raw, { allowEmpty = false, forWrite = false } = {}) {
  if (raw === undefined || raw === null || raw === "" || raw === ".") {
    check(allowEmpty, 400, "File path is required.");
    return "";
  }
  check(typeof raw === "string" && !raw.includes("\0") && !raw.includes("\\"), 400, "Invalid file path.");
  check(!raw.startsWith("/") && !isAbsolute(raw), 400, "File path must be relative to the Space folder.");
  const trimmed = raw.endsWith("/") && allowEmpty ? raw.slice(0, -1) : raw;
  if (!trimmed && allowEmpty) return "";
  return trimmed.split("/").map(part => validateSegment(part, { forWrite })).join("/");
}

function sanitizeBase(raw, fallback) {
  let name = String(raw ?? "").normalize("NFC").trim()
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]+/g, "-")
    .replace(/_vti_/gi, "-")
    .replace(/\s+/g, " ")
    .replace(/^[.\s-]+|[.\s-]+$/g, "");
  if (!name || RESERVED_BASE.test(name) || RESERVED_BASE.test(name.split(".")[0]) ||
      isIgnoredName(name) || isConflictName(name) || name.toLowerCase() === ".lock") {
    name = fallback;
  }
  if (name.length > 120) name = name.slice(0, 120).replace(/[.\s-]+$/g, "") || fallback;
  return name;
}

export function sanitizeFolderName(displayName, takenKeys = new Set()) {
  const base = sanitizeBase(displayName, "space");
  let candidate = base;
  let n = 2;
  while (takenKeys.has(candidate.normalize("NFC").toLowerCase())) {
    candidate = `${base}-${n++}`;
  }
  return candidate;
}

export function sanitizeFileName(rawName, { appendMd = false } = {}) {
  const normalized = String(rawName ?? "").normalize("NFC").trim();
  const rawExt = extname(normalized);
  const lowerExt = rawExt.toLowerCase();
  let ext, rawStem;
  if (appendMd) {
    if (NOTE_TEXT_EXTS.has(lowerExt)) {
      ext = rawExt;
      rawStem = normalized.slice(0, -rawExt.length);
    } else {
      ext = ".md";
      rawStem = normalized;
    }
  } else {
    const hasExt = rawExt.length > 1 && rawExt.length <= 16 && /^\.[a-z0-9]+$/i.test(rawExt);
    ext = hasExt ? rawExt : "";
    rawStem = hasExt ? normalized.slice(0, -rawExt.length) : normalized;
  }
  const stem = sanitizeBase(rawStem, "document");
  return `${stem}${ext}`;
}

export function parseRangeHeader(header, totalSize) {
  if (header === undefined || header === null || header === "") return null;
  check(typeof header === "string", 400, "Invalid Range header.");
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) {
    throw fail(416, "Invalid byte range.", { contentRange: `bytes */${totalSize}` });
  }
  if (totalSize === 0) {
    throw fail(416, "Requested range not satisfiable.", { contentRange: "bytes */0" });
  }
  let start, end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      throw fail(416, "Requested range not satisfiable.", { contentRange: `bytes */${totalSize}` });
    }
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), totalSize - 1) : totalSize - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || start > end) {
    throw fail(416, "Requested range not satisfiable.", { contentRange: `bytes */${totalSize}` });
  }
  return { start, end, length: end - start + 1 };
}

function isSameOrInside(candidate, base) {
  if (!candidate || !base) return false;
  if (candidate === base) return true;
  return candidate.startsWith(base === sep ? sep : base + sep);
}

const datalessCache = new Map();

function defaultIsDataless(fullPath, st) {
  if (process.platform !== "darwin") return false;
  if (st.size === 0n || st.blocks > 0n) return false;
  const key = `${fullPath}\0${st.ino}\0${st.mtimeNs}\0${st.size}\0${st.blocks}`;
  const cached = datalessCache.get(key);
  if (cached !== undefined) return cached;
  let result = true;
  try {
    // BSD stat(1) calls lstat(2) and never opens or hydrates the file.
    const out = execFileSync("/usr/bin/stat", ["-f", "%f", fullPath], {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    result = (BigInt(out.trim()) & SF_DATALESS) !== 0n;
  } catch {
    result = true;
  }
  if (datalessCache.size >= MAX_DATALESS_CACHE) datalessCache.clear();
  datalessCache.set(key, result);
  return result;
}

function requirePrivateFile(fs, filePath) {
  const st = fs.lstatSync(filePath);
  check(st.isFile() && st.uid === process.getuid() && (st.mode & 0o077) === 0, 400,
    "Storage root configuration must be a private 0600 file owned by the current user.");
}

function validateRootId(id) {
  check(typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id), 400, "Invalid storage root ID.");
  return id;
}

function safeRevisionToken(revisionId) {
  check(typeof revisionId === "string" && /^[a-zA-Z0-9._-]{1,128}$/.test(revisionId), 400, "Invalid revision ID.");
  return revisionId;
}

function diskStamp(st) {
  return `${st.mtimeNs}:${st.ctimeNs}:${st.ino}`;
}

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function openNoFollow(fs, fullPath) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  try {
    return fs.openSync(fullPath, flags);
  } catch (err) {
    if (err?.code === "ELOOP") throw fail(403, "Symlinks are not allowed in Space folders.");
    throw err;
  }
}

function readFileNoFollow(fs, fullPath, { maxBytes = null } = {}) {
  const fd = openNoFollow(fs, fullPath);
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    check(st.isFile(), 403, "Target path must be a regular file.");
    const size = Number(st.size);
    if (maxBytes !== null && size > maxBytes) {
      throw fail(413, "File is too large for inline read. Use streamed download.");
    }
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(size, 1), 256 * 1024));
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (maxBytes !== null && total > maxBytes) {
        throw fail(413, "File is too large for inline read. Use streamed download.");
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { bytes: Buffer.concat(chunks, total), stat: st };
  } finally {
    fs.closeSync(fd);
  }
}

function sha256FileSync(fs, fullPath) {
  const fd = openNoFollow(fs, fullPath);
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    check(st.isFile(), 403, "Target path must be a regular file.");
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

async function sha256File(fs, filePath) {
  const hash = createHash("sha256");
  const fd = openNoFollow(fs, filePath);
  const stream = fs.createReadStream(filePath, { fd, autoClose: true });
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

export function createSpaceFiles(db, options = {}) {
  const fs = options.fs ?? defaultFs;
  const tetDir = options.tetDir ? resolve(options.tetDir) : null;
  const localHostId = options.localHostId ?? null;
  const localHostName = options.localHostName || hostname();
  const trashItem = options.trashItem ?? moveToSystemTrash;
  const isDataless = options.isDataless ?? defaultIsDataless;
  const onChange = options.onChange ?? (() => {});
  const extraForbidden = (options.forbiddenPaths ?? []).map(p => resolve(p));
  const nostrekaHome = options.nostrekaHome ?? process.env.NOSTREKA_HOME ?? null;
  const seszatHome = options.seszatHome ?? process.env.SESZAT_HOME ?? null;
  const now = options.now ?? (() => Date.now());
  const computerInfo = () => ({ id: localHostId, name: localHostName });

  const sql = db.createTagStore();
  db.exec(`
    CREATE TABLE IF NOT EXISTS lib_storage_defaults (
      id INTEGER PRIMARY KEY CHECK(id=1),
      hostId TEXT,
      rootId TEXT NOT NULL DEFAULT 'spaces'
    );
    INSERT OR IGNORE INTO lib_storage_defaults(id, hostId, rootId) VALUES (1, NULL, 'spaces');
    CREATE TABLE IF NOT EXISTS lib_storage_roots (
      rootId TEXT PRIMARY KEY,
      realPath TEXT NOT NULL,
      dev TEXT NOT NULL,
      ino TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lib_space_restore(spaceId TEXT PRIMARY KEY, rootId TEXT, point TEXT);
    CREATE TABLE IF NOT EXISTS lib_space_files (
      spaceId TEXT NOT NULL REFERENCES lib_spaces(id) ON DELETE CASCADE,
      relPath TEXT NOT NULL,
      itemId TEXT NOT NULL,
      revisionId TEXT NOT NULL,
      diskMtimeNs TEXT,
      diskSize INTEGER,
      sha256 TEXT,
      mime TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'document',
      searchable TEXT NOT NULL DEFAULT 'name',
      dataless INTEGER NOT NULL DEFAULT 0,
      words TEXT NOT NULL DEFAULT '',
      updatedAt TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      changeSeq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (spaceId, relPath)
    );
    CREATE INDEX IF NOT EXISTS lib_space_files_item ON lib_space_files(itemId);
    CREATE INDEX IF NOT EXISTS lib_space_files_seq ON lib_space_files(changeSeq);
    CREATE TABLE IF NOT EXISTS lib_space_previous_names (
      spaceId TEXT NOT NULL REFERENCES lib_spaces(id) ON DELETE CASCADE,
      item TEXT NOT NULL,
      relPath TEXT NOT NULL,
      PRIMARY KEY (spaceId, item, relPath)
    );
    CREATE TABLE IF NOT EXISTS lib_space_undo (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      spaceId TEXT NOT NULL REFERENCES lib_spaces(id) ON DELETE CASCADE,
      relPath TEXT NOT NULL,
      itemId TEXT NOT NULL,
      revisionId TEXT NOT NULL UNIQUE,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL,
      mime TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      blobFile TEXT NOT NULL,
      preserved INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS lib_space_undo_path ON lib_space_undo(spaceId, relPath, seq DESC);
    CREATE INDEX IF NOT EXISTS lib_space_undo_item ON lib_space_undo(itemId, seq DESC);
    CREATE TABLE IF NOT EXISTS lib_space_archive (
      revisionId TEXT PRIMARY KEY,
      spaceId TEXT NOT NULL REFERENCES lib_spaces(id) ON DELETE CASCADE,
      itemId TEXT NOT NULL,
      relPath TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL,
      mime TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      blobFile TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS lib_space_archive_space ON lib_space_archive(spaceId, itemId);
    CREATE TABLE IF NOT EXISTS lib_file_migrations (
      itemId TEXT PRIMARY KEY,
      spaceId TEXT NOT NULL,
      relPath TEXT NOT NULL,
      latestRevisionId TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      status TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lib_space_uploads (
      uploadId TEXT PRIMARY KEY,
      spaceId TEXT NOT NULL REFERENCES lib_spaces(id) ON DELETE CASCADE,
      relPath TEXT NOT NULL,
      baseRevisionId TEXT,
      expectedSize INTEGER,
      expectedSha256 TEXT,
      receivedBytes INTEGER NOT NULL DEFAULT 0,
      tempPath TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      committedRevisionId TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lib_storage_cursors (
      hostId TEXT PRIMARY KEY,
      cursor INTEGER NOT NULL DEFAULT 0,
      updatedAt TEXT NOT NULL
    );
  `);
  const undoCols = new Set(db.prepare("PRAGMA table_info(lib_space_undo)").all().map(c => c.name));
  if (!undoCols.has("preserved")) db.exec("ALTER TABLE lib_space_undo ADD COLUMN preserved INTEGER NOT NULL DEFAULT 0");
  if (!undoCols.has("created")) db.exec("ALTER TABLE lib_space_undo ADD COLUMN created INTEGER NOT NULL DEFAULT 0");
  if (!undoCols.has("deleted")) db.exec("ALTER TABLE lib_space_undo ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0");
  db.exec("CREATE INDEX IF NOT EXISTS lib_space_undo_deleted ON lib_space_undo(spaceId, deleted, seq DESC)");

  const defaultSpacesPath = tetDir ? resolve(join(tetDir, "spaces")) : null;

  const undoDir = tetDir ? join(tetDir, "space-undo") : null;
  const archiveDir = tetDir ? join(tetDir, "space-archive") : null;
  const defaultStagingDir = tetDir ? join(tetDir, "space-staging") : null;

  function canonicalPath(p) {
    const abs = resolve(p);
    try { return fs.realpathSync(abs); } catch { return abs; }
  }

  function collectForbidden({ builtIn }) {
    const raw = [];
    // Local and --tet-only homes run Seszat with SESZAT_HOME=NOSTREKA_HOME and place
    // tetDir at $NOSTREKA_HOME/userdata/secrets/tet; the built-in spaces/ child is
    // intentionally inside that home while custom roots must never overlap it.
    const tetCanon = tetDir && canonicalPath(tetDir);
    const seszatCanon = seszatHome && canonicalPath(seszatHome);
    const tetInsideSeszat = tetCanon && seszatCanon &&
      tetCanon !== seszatCanon && isSameOrInside(tetCanon, seszatCanon);
    if (seszatHome && (!builtIn || !tetInsideSeszat)) {
      raw.push(resolve(seszatHome));
    }
    if (!builtIn) {
      raw.push(...extraForbidden);
      if (nostrekaHome) raw.push(resolve(nostrekaHome));
      if (tetDir) raw.push(tetDir);
    }
    const expanded = new Set();
    for (const p of raw) {
      expanded.add(p);
      try { expanded.add(fs.realpathSync(p)); } catch { /* path may not exist yet */ }
    }
    return [...expanded];
  }

  function assertRootPathAllowed(candidatePath, { builtIn = false } = {}) {
    check(typeof candidatePath === "string" && isAbsolute(candidatePath), 400, "Storage root path must be absolute.");
    const resolved = resolve(candidatePath);
    const pathsToCheck = [resolved];
    try { pathsToCheck.push(fs.realpathSync(resolved)); } catch { /* checked again on open */ }

    if (builtIn) {
      check(defaultSpacesPath && resolved === defaultSpacesPath, 403, "Invalid default Spaces root.");
      for (const p of pathsToCheck) {
        if (tetDir && p === tetDir) throw fail(403, "Storage root cannot export Tet home internals.");
        for (const forbidden of collectForbidden({ builtIn: true })) {
          if (isSameOrInside(p, forbidden) || isSameOrInside(forbidden, p)) {
            throw fail(403, "Storage root overlaps a protected directory.");
          }
        }
      }
      return resolved;
    }

    for (const p of pathsToCheck) {
      for (const forbidden of collectForbidden({ builtIn: false })) {
        if (isSameOrInside(p, forbidden) || isSameOrInside(forbidden, p)) {
          throw fail(403, "Storage root cannot overlap NOSTREKA_HOME, SESZAT_HOME or Tet home internals.");
        }
      }
    }
    return resolved;
  }

  // Load host-local approved roots. Never accept root paths over remote APIs.
  const roots = new Map();
  const backupRoots = new Map();
  const libraryRoots = new Map();
  const activeBackupWrites = new Map(); // rootId -> count
  const pruningBackupRoots = new Map(); // rootId -> Promise
  if (defaultSpacesPath && options.enableDefaultRoot !== false) {
    assertRootPathAllowed(defaultSpacesPath, { builtIn: true });
    roots.set("spaces", {
      id: "spaces",
      label: "Local Spaces",
      path: defaultSpacesPath,
      readOnly: false,
      stagingDir: defaultStagingDir,
      builtIn: true,
    });
  }

  // Backup and library roots come from their own config lists. A build that predates them
  // ignores the lists, so it can never expose such a root as a Space root.
  function registerConfiguredRoot(spec, approved = roots) {
    check(spec && typeof spec === "object", 400, "Invalid storage root entry.");
    const id = validateRootId(spec.id);
    check(id !== "spaces", 400, "Storage root ID 'spaces' is reserved for the default local root.");
    const resolved = assertRootPathAllowed(spec.path, { builtIn: false });
    let stagingDir = null;
    if (spec.stagingDir !== undefined) {
      check(typeof spec.stagingDir === "string" && isAbsolute(spec.stagingDir), 400, "Staging path must be absolute.");
      const stResolved = assertRootPathAllowed(spec.stagingDir, { builtIn: false });
      check(!isSameOrInside(stResolved, resolved) && !isSameOrInside(resolved, stResolved), 403,
        "Staging directory must live outside the Space root.");
      stagingDir = stResolved;
    }
    let mountPath = null;
    if (spec.mountPath !== undefined) {
      check(typeof spec.mountPath === "string" && isAbsolute(spec.mountPath), 400, "Mount path must be absolute.");
      mountPath = resolve(spec.mountPath);
      check(isSameOrInside(resolved, mountPath), 400, "Mount path must contain the storage root.");
    }
    // Never treat a backup folder as a Space root because of a misplaced entry.
    check(spec.purpose === undefined, 400, "Declare backup roots under backupRoots.");
    check(![roots, backupRoots, libraryRoots].some(list => list.has(id)), 400, "Duplicate storage root ID.");
    approved.set(id, {
      id,
      label: typeof spec.label === "string" && spec.label.trim() ? spec.label.trim() : id,
      path: resolved,
      readOnly: spec.readOnly === true,
      stagingDir,
      mountPath,
      requireDistinctMount: spec.requireDistinctMount === true,
      expectedDev: spec.expectedDev !== undefined ? String(spec.expectedDev) : undefined,
      expectedIno: spec.expectedIno !== undefined ? String(spec.expectedIno) : undefined,
      builtIn: false,
    });
  }

  for (const spec of options.roots ?? []) registerConfiguredRoot(spec);
  for (const spec of options.backupRoots ?? []) registerConfiguredRoot(spec, backupRoots);
  for (const spec of options.libraryRoots ?? []) registerConfiguredRoot(spec, libraryRoots);
  if (tetDir && options.loadRootsFile !== false) {
    const rootsFile = join(tetDir, "storage-roots.json");
    if (fs.existsSync(rootsFile)) {
      requirePrivateFile(fs, rootsFile);
      let parsed;
      try { parsed = JSON.parse(fs.readFileSync(rootsFile, "utf8")); }
      catch { throw fail(400, "Invalid storage-roots.json configuration."); }
      const list = Array.isArray(parsed) ? parsed : parsed?.roots;
      check(Array.isArray(list), 400, "Invalid storage-roots.json format.");
      for (const spec of list) registerConfiguredRoot(spec);
    }
  }

  let nextChangeSeq = (sql.get`SELECT coalesce(max(changeSeq), 0) AS n FROM lib_space_files`?.n ?? 0);
  const bumpSeq = () => ++nextChangeSeq;

  function hasTable(name) {
    return Boolean(sql.get`SELECT 1 FROM sqlite_schema WHERE type='table' AND name=${name}`);
  }

  function invalidateVectors(itemId) {
    if (!itemId || !hasTable("tet_vectors")) return;
    const thread = JSON.stringify({ source: "library", environmentId: "home", threadId: itemId });
    sql.run`DELETE FROM tet_vectors WHERE thread=${thread}`;
  }

  const remoteHosts = options.remoteHosts ?? null;
  // Transient in-memory small-text cache for remote Space search/embeddings (never persisted on Tet home disk).
  const remoteTextCache = new Map();
  const MAX_REMOTE_TEXT_CACHE = 1024;

  function cacheRemoteText(itemId, revisionId, text) {
    if (typeof text !== "string" || !itemId || !revisionId) return;
    const key = `${itemId}:${revisionId}`;
    remoteTextCache.delete(key);
    remoteTextCache.set(key, text);
    if (remoteTextCache.size > MAX_REMOTE_TEXT_CACHE) {
      remoteTextCache.delete(remoteTextCache.keys().next().value);
    }
  }

  function isRemoteHostKnown(hostId) {
    return Boolean(hostId && !isLocalHost(hostId) && remoteHosts?.has?.(hostId));
  }

  function hasHostRoot(hostId, rootId) {
    if (isLocalHost(hostId)) return roots.has(rootId);
    return Boolean(remoteHosts?.hasRoot?.(hostId, rootId));
  }

  function getRemoteCursor(hostId) {
    const row = sql.get`SELECT cursor FROM lib_storage_cursors WHERE hostId=${hostId}`;
    return row?.cursor ?? 0;
  }

  function applyRemoteChanges(hostId, { cursor, changes = [] } = {}, { allowedSpaceIds = null } = {}) {
    check(typeof hostId === "string" && hostId.length > 0 && !isLocalHost(hostId), 400, "Invalid remote storage host ID.");
    // Enforce strict host isolation: a storage host may only update rows for Spaces bound to it.
    let allowed = allowedSpaceIds;
    if (!allowed) {
      allowed = new Set();
      if (hasTable("lib_spaces")) {
        for (const sp of sql.all`SELECT id, storageHostId, storageRootId FROM lib_spaces`) {
          if (effectiveBinding(sp).storageHostId === hostId) allowed.add(sp.id);
        }
      }
    }
    let updated = 0;
    const timestamp = new Date(now()).toISOString();
    for (const entry of changes) {
      if (!entry || typeof entry !== "object") continue;
      const { spaceId, path: rawPath, revisionId, sha256 = null, size = 0, mime = "application/octet-stream",
        deleted = false, dataless = false, text, updatedAt } = entry;
      if (!spaceId || !rawPath || !allowed.has(spaceId)) continue;
      let relPath;
      try { relPath = normalizeRelPath(rawPath, { forWrite: false }); }
      catch { continue; }
      const existing = sql.get`SELECT itemId, revisionId, deleted, dataless FROM lib_space_files
        WHERE spaceId=${spaceId} AND relPath=${relPath}`;
      // Always own itemId locally per (spaceId, relPath) so a remote host can never collide with or invalidate another Space's vectors.
      const effectiveItemId = existing?.itemId || randomUUID();
      if (deleted || dataless) {
        if (existing) {
          sql.run`UPDATE lib_space_files SET deleted=${Number(Boolean(deleted))}, dataless=${Number(Boolean(dataless))},
            words='', updatedAt=${updatedAt ?? timestamp}, changeSeq=${bumpSeq()}
            WHERE spaceId=${spaceId} AND relPath=${relPath}`;
          invalidateVectors(existing.itemId);
          updated++;
        } else if (dataless) {
          sql.run`INSERT INTO lib_space_files(spaceId, relPath, itemId, revisionId, diskMtimeNs, diskSize, sha256, mime, kind, searchable, dataless, words, updatedAt, deleted, changeSeq)
            VALUES (${spaceId}, ${relPath}, ${effectiveItemId}, ${revisionId ?? randomUUID()}, 'remote', ${size}, NULL, ${mime}, 'document', 'name', 1, '', ${updatedAt ?? timestamp}, 0, ${bumpSeq()})`;
          updated++;
        }
        continue;
      }
      const textBody = typeof text === "string" ? text : "";
      const searchable = textBody ? "text" : "name";
      const words = fold(textBody ? `${relPath}\n${textBody}` : relPath);
      const kind = mime === "text/markdown" ? "note" : "document";
      const effectiveRev = revisionId || randomUUID();
      sql.run`INSERT INTO lib_space_files(spaceId, relPath, itemId, revisionId, diskMtimeNs, diskSize, sha256, mime, kind, searchable, dataless, words, updatedAt, deleted, changeSeq)
        VALUES (${spaceId}, ${relPath}, ${effectiveItemId}, ${effectiveRev}, 'remote', ${size}, ${sha256}, ${mime}, ${kind}, ${searchable}, 0, ${words}, ${updatedAt ?? timestamp}, 0, ${bumpSeq()})
        ON CONFLICT(spaceId, relPath) DO UPDATE SET revisionId=excluded.revisionId,
          diskMtimeNs='remote', diskSize=excluded.diskSize, sha256=excluded.sha256, mime=excluded.mime,
          kind=excluded.kind, searchable=excluded.searchable, dataless=0, words=excluded.words,
          updatedAt=excluded.updatedAt, deleted=0, changeSeq=excluded.changeSeq`;
      if (textBody) cacheRemoteText(effectiveItemId, effectiveRev, textBody);
      if (!existing || existing.revisionId !== effectiveRev || existing.deleted || existing.dataless) {
        invalidateVectors(effectiveItemId);
      }
      updated++;
    }
    if (Number.isSafeInteger(cursor) && cursor >= 0) {
      sql.run`INSERT INTO lib_storage_cursors(hostId, cursor, updatedAt) VALUES (${hostId}, ${cursor}, ${timestamp})
        ON CONFLICT(hostId) DO UPDATE SET cursor=excluded.cursor, updatedAt=excluded.updatedAt`;
    }
    return updated;
  }

  function readTextForEmbedding(space, row, { rawOnly = false } = {}) {
    const binding = effectiveBinding(space);
    if (isLocalHost(binding.storageHostId)) {
      const local = readTextIfLocal(space, row.relPath);
      if (!local || local.mtimeNs !== row.diskMtimeNs || local.size !== row.diskSize) return null;
      return local.text;
    }
    const key = `${row.itemId}:${row.revisionId}`;
    const cached = remoteTextCache.get(key);
    if (cached !== undefined) {
      remoteTextCache.delete(key);
      remoteTextCache.set(key, cached);
      return cached;
    }
    if (rawOnly) return null;
    return typeof row.words === "string" && row.words.trim() ? row.words : null;
  }

  function getDefaultBinding() {
    const row = sql.get`SELECT hostId, rootId FROM lib_storage_defaults WHERE id=1`;
    return {
      storageHostId: row?.hostId ?? localHostId,
      storageRootId: row?.rootId ?? "spaces",
    };
  }

  function setDefaultBinding({ storageHostId, storageRootId } = {}) {
    check(movingSpaces.size === 0, 409, "Wait for Space storage moves to finish before changing the default root.");
    const raw = sql.get`SELECT hostId, rootId FROM lib_storage_defaults WHERE id=1`;
    const prevRawHostId = raw?.hostId ?? null;
    const prevRootId = raw?.rootId ?? "spaces";
    const nextHostId = storageHostId === undefined ? prevRawHostId : storageHostId;
    const nextRootId = storageRootId === undefined ? prevRootId : validateRootId(storageRootId);
    check(nextHostId === null || (typeof nextHostId === "string" && nextHostId.trim().length > 0 && !nextHostId.includes("\0")),
      400, "Invalid storage host ID.");
    const targetIsLocal = isLocalHost(nextHostId);
    check(targetIsLocal || isRemoteHostKnown(nextHostId), 400, "Remote storage hosts are not connected yet.");
    check(hasHostRoot(nextHostId, nextRootId), 404, "Storage root not found.");
    if (targetIsLocal) {
      verifyRoot(nextRootId, { requireWritable: true, createBuiltIn: true });
    }

    const pinnedIds = [];
    const prevEffectiveHostId = prevRawHostId ?? localHostId ?? null;
    const nextEffectiveHostId = nextHostId ?? localHostId ?? null;
    const pinAllRemote = Number(!isLocalHost(prevEffectiveHostId));
    const changed = nextEffectiveHostId !== prevEffectiveHostId || nextRootId !== prevRootId;
    if (changed) {
      db.exec("SAVEPOINT set_default_storage");
      try {
        // Pin each inherited column separately on materialized Spaces (and any remote-inheriting Space) so changing the default never orphans files.
        for (const row of sql.all`SELECT id FROM lib_spaces
          WHERE (folderCreated=1 OR ${pinAllRemote}=1)
            AND (storageRootId IS NULL OR (storageHostId IS NULL AND ${prevEffectiveHostId} IS NOT NULL))`) {
          pinnedIds.push(row.id);
        }
        sql.run`UPDATE lib_spaces
          SET storageHostId = coalesce(storageHostId, ${prevEffectiveHostId}),
              storageRootId = coalesce(storageRootId, ${prevRootId})
          WHERE (folderCreated=1 OR ${pinAllRemote}=1)
            AND (storageRootId IS NULL OR (storageHostId IS NULL AND ${prevEffectiveHostId} IS NOT NULL))`;
        sql.run`UPDATE lib_storage_defaults SET hostId=${nextHostId ?? null}, rootId=${nextRootId} WHERE id=1`;
        db.exec("RELEASE set_default_storage");
      } catch (err) {
        db.exec("ROLLBACK TO set_default_storage; RELEASE set_default_storage");
        throw err;
      }
      for (const id of pinnedIds) {
        if (!watchers.has(id)) continue;
        unwatchSpace(id);
        const fresh = sql.get`SELECT * FROM lib_spaces WHERE id=${id}`;
        if (fresh) watchSpace(fresh);
      }
    }
    return getDefaultBinding();
  }

  function snapshotDirectoryManifest(rootDir) {
    const manifest = new Map();
    function walk(dir, prefix) {
      for (const name of fs.readdirSync(dir)) {
        if (isIgnoredName(name)) continue;
        const full = join(dir, name);
        const rel = (prefix ? `${prefix}/${name}` : name).normalize("NFC");
        const st = fs.lstatSync(full, { bigint: true });
        check(!st.isSymbolicLink(), 403, "Cannot move Space containing symlinks.");
        if (st.isDirectory()) {
          manifest.set(rel, { kind: "dir", ino: st.ino, item: folderItem(st) });
          walk(full, rel);
        } else if (st.isFile()) {
          check(!isDataless(full, st), 409, "Cannot move Space containing cloud-only placeholder files across volumes.");
          manifest.set(rel, { kind: "file", size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: st.ino });
        } else {
          throw fail(403, "Cannot move Space containing special filesystem entries.");
        }
      }
    }
    walk(rootDir, "");
    return manifest;
  }

  function manifestsEqual(a, b) {
    if (a.size !== b.size) return false;
    for (const [key, av] of a) {
      const bv = b.get(key);
      if (!bv || av.kind !== bv.kind || av.ino !== bv.ino) return false;
      if (av.kind === "file" && (av.size !== bv.size || av.mtimeNs !== bv.mtimeNs || av.ctimeNs !== bv.ctimeNs)) {
        return false;
      }
    }
    return true;
  }

  async function copyDirectoryAsync(srcDir, dstDir) {
    await fs.promises.mkdir(dstDir, { recursive: true, mode: 0o700 });
    for (const name of await fs.promises.readdir(srcDir)) {
      if (isIgnoredName(name)) continue;
      const srcPath = join(srcDir, name);
      const dstPath = join(dstDir, name);
      const st = await fs.promises.lstat(srcPath, { bigint: true });
      check(!st.isSymbolicLink(), 403, "Cannot move Space containing symlinks.");
      if (st.isDirectory()) {
        await copyDirectoryAsync(srcPath, dstPath);
      } else if (st.isFile()) {
        check(!isDataless(srcPath, st), 409, "Cannot move Space containing cloud-only placeholder files across volumes.");
        await fs.promises.copyFile(srcPath, dstPath);
      }
    }
  }

  function refreshMovedStamps(spaceId, targetSpaceDir, beforeManifest) {
    // Preserve existing revisionId and sha256 across cross-volume copies only when the source file
    // still matched the indexed stamp; externally modified files must reconcile to a fresh revisionId.
    for (const row of sql.all`SELECT relPath, diskMtimeNs, diskSize FROM lib_space_files WHERE spaceId=${spaceId} AND deleted=0`) {
      const before = beforeManifest.get(row.relPath);
      if (!before || before.kind !== "file") continue;
      if (row.diskMtimeNs !== `${before.mtimeNs}:${before.ctimeNs}:${before.ino}` || row.diskSize !== Number(before.size)) {
        continue;
      }
      try {
        const { stat } = resolveTargetPath(targetSpaceDir, row.relPath, { mustExist: true });
        if (stat?.isFile()) {
          sql.run`UPDATE lib_space_files SET diskMtimeNs=${diskStamp(stat)}, diskSize=${Number(stat.size)}
            WHERE spaceId=${spaceId} AND relPath=${row.relPath}`;
        }
      } catch { /* reconciled below */ }
    }
    // A copied folder is a new one on disk, so hand its earlier names over.
    for (const [relPath, before] of beforeManifest) {
      if (before.kind !== "dir") continue;
      try {
        const { stat } = resolveTargetPath(targetSpaceDir, relPath, { mustExist: true });
        sql.run`UPDATE OR REPLACE lib_space_previous_names SET item=${folderItem(stat)}
          WHERE spaceId=${spaceId} AND item=${before.item}`;
      } catch { /* the folder is gone, and its names with it */ }
    }
  }

  function unwatchSpace(spaceId) {
    clearTimeout(timers.get(spaceId));
    timers.delete(spaceId);
    const watcher = watchers.get(spaceId);
    if (watcher) {
      watchers.delete(spaceId);
      try { watcher.close(); } catch { /* ignore */ }
    }
  }

  const movingSpaces = new Set();

  async function moveSpaceToBinding(space, { storageHostId = null, storageRootId = null, expectedHostId, expectedRootId } = {}) {
    check(storageHostId === null || (typeof storageHostId === "string" && storageHostId.trim().length > 0 && !storageHostId.includes("\0")),
      400, "Invalid storage host ID.");
    const normalizedRoot = storageRootId === null ? null : validateRootId(storageRootId);
    const defaults = getDefaultBinding();
    const cur = effectiveBinding(space);
    const targetHostId = storageHostId ?? defaults.storageHostId;
    const targetRootId = normalizedRoot ?? defaults.storageRootId;
    check((expectedHostId === undefined || expectedHostId === targetHostId) &&
      (expectedRootId === undefined || expectedRootId === targetRootId),
      409, "The default storage location changed. Cancel and choose the destination again.");
    const targetIsLocal = isLocalHost(targetHostId);
    check(targetIsLocal || isRemoteHostKnown(targetHostId), 400, "Remote storage hosts are not connected yet.");

    if (targetHostId === cur.storageHostId && targetRootId === cur.storageRootId) {
      sql.run`UPDATE lib_spaces SET storageHostId=${storageHostId}, storageRootId=${normalizedRoot} WHERE id=${space.id}`;
      return { storageHostId: targetHostId, storageRootId: targetRootId, moved: false };
    }

    // Refuse rebinding any Space already bound to a remote storage host until cross-host/remote-root move exists:
    // binary-only files (photos/videos/PDFs) are not indexed in Tet home, so checking lib_space_files alone would strand them.
    check(isLocalHost(cur.storageHostId), 409,
      "Moving a Space off a remote storage host is not supported yet; move its folder manually first.");

    if (!targetIsLocal) {
      check(!movingSpaces.has(space.id), 409, "This Space is already moving to another storage root.");
      const abandonedCutoff = new Date(now() - 15 * 60 * 1000).toISOString();
      for (const stale of sql.all`SELECT uploadId, tempPath FROM lib_space_uploads WHERE spaceId=${space.id} AND status='open' AND updatedAt < ${abandonedCutoff}`) {
        fs.rmSync(stale.tempPath, { force: true });
        sql.run`DELETE FROM lib_space_uploads WHERE uploadId=${stale.uploadId}`;
      }
      check(!sql.get`SELECT 1 FROM lib_space_uploads WHERE spaceId=${space.id} AND status='open' LIMIT 1`,
        409, "Wait for active uploads to finish before moving this Space.");
      check(hasHostRoot(targetHostId, targetRootId), 404, "Storage root not found.");
      const hasIndexedFiles = Boolean(
        sql.get`SELECT 1 FROM lib_space_files WHERE spaceId=${space.id} AND deleted=0 LIMIT 1`,
      );
      let hasLocalEntries = false;
      try {
        const { spaceDir } = resolveSpaceDir(space, { requireWritable: false });
        hasLocalEntries = fs.readdirSync(spaceDir).some(name => !isIgnoredName(name));
      } catch (err) {
        if (err?.status !== 404) throw err;
      }
      check(!hasIndexedFiles && !hasLocalEntries, 409,
        "Move or empty existing Space files before rebinding to a different storage host.");
      await remoteHosts.ensureSpace(targetHostId, {
        id: space.id, name: space.name, folderName: space.folderName, storageRootId: targetRootId,
      }, { exclusive: true });
      unwatchSpace(space.id);
      sql.run`UPDATE lib_spaces SET storageHostId=${storageHostId}, storageRootId=${normalizedRoot}, folderCreated=1 WHERE id=${space.id}`;
      return { storageHostId: targetHostId, storageRootId: targetRootId, moved: false, remote: true };
    }

    check(!movingSpaces.has(space.id), 409, "This Space is already moving to another storage root.");
    // Prune abandoned open uploads (idle >15m) so stalled uploads never wedge Space moves for 24h.
    const abandonedCutoff = new Date(now() - 15 * 60 * 1000).toISOString();
    for (const stale of sql.all`SELECT uploadId, tempPath FROM lib_space_uploads WHERE spaceId=${space.id} AND status='open' AND updatedAt < ${abandonedCutoff}`) {
      fs.rmSync(stale.tempPath, { force: true });
      sql.run`DELETE FROM lib_space_uploads WHERE uploadId=${stale.uploadId}`;
    }
    check(!sql.get`SELECT 1 FROM lib_space_uploads WHERE spaceId=${space.id} AND status='open' LIMIT 1`,
      409, "Wait for active uploads to finish before moving this Space.");

    check(roots.has(targetRootId), 404, "Storage root not found.");
    const targetVerified = verifyRoot(targetRootId, { requireWritable: true, createBuiltIn: true });
    const folderName = validateSegment(space.folderName, { forWrite: false });
    const targetSpaceDir = join(targetVerified.realPath, folderName);
    check(!fs.existsSync(targetSpaceDir), 409, "A folder with this name already exists in the target root.");

    // Verify source root strictly first: an unplugged/missing/unmounted source root must never be treated as empty.
    check(isLocalHost(cur.storageHostId), 409, "Source storage host is not local.");
    const sourceVerified = verifyRoot(cur.storageRootId, { requireWritable: true, createBuiltIn: false });
    const candidateSourceDir = join(sourceVerified.realPath, folderName);
    let sourceDir = null;
    try {
      const srcStat = fs.lstatSync(candidateSourceDir, { bigint: true });
      check(!srcStat.isSymbolicLink() && srcStat.isDirectory(), 403, "Space folder must be a real directory.");
      sourceDir = fs.realpathSync(candidateSourceDir);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
      check(!sql.get`SELECT 1 FROM lib_space_files WHERE spaceId=${space.id} AND deleted=0 LIMIT 1`,
        409, "Source Space folder is missing; restore or reconnect it before moving storage.");
    }

    movingSpaces.add(space.id);
    const wasWatching = watchers.has(space.id);
    unwatchSpace(space.id);
    let completed = false;
    try {
      if (sourceDir) {
        let renamed = false;
        if (sourceVerified.dev === targetVerified.dev) {
          try {
            fs.renameSync(sourceDir, targetSpaceDir);
            renamed = true;
          } catch (err) {
            if (err?.code !== "EXDEV") throw err;
          }
        }
        if (!renamed) {
          const beforeManifest = snapshotDirectoryManifest(sourceDir);
          const stagedDir = join(targetVerified.stagingDir, `move-space-${process.pid}-${randomBytes(6).toString("hex")}`);
          try {
            await copyDirectoryAsync(sourceDir, stagedDir);
            const afterManifest = snapshotDirectoryManifest(sourceDir);
            check(manifestsEqual(beforeManifest, afterManifest), 409,
              "Space files changed while moving. Retry once edits finish.");
            fs.renameSync(stagedDir, targetSpaceDir);
          } catch (err) {
            fs.rmSync(stagedDir, { recursive: true, force: true });
            throw err;
          }
          sql.run`UPDATE lib_spaces SET storageHostId=${storageHostId}, storageRootId=${normalizedRoot}, folderCreated=1 WHERE id=${space.id}`;
          refreshMovedStamps(space.id, targetSpaceDir, beforeManifest);
          completed = true;
          try {
            fs.rmSync(sourceDir, { recursive: true, force: true });
          } catch (err) {
            console.warn("Failed to remove old Space folder after move:", err?.message ?? err);
          }
        }
      } else {
        fs.mkdirSync(targetSpaceDir, { mode: 0o700 });
      }
      if (!completed) {
        sql.run`UPDATE lib_spaces SET storageHostId=${storageHostId}, storageRootId=${normalizedRoot}, folderCreated=1 WHERE id=${space.id}`;
        completed = true;
      }
      const updatedSpace = { ...space, storageHostId, storageRootId: normalizedRoot };
      reconcileSpace(updatedSpace);
      return { storageHostId: targetHostId, storageRootId: targetRootId, moved: Boolean(sourceDir) };
    } finally {
      movingSpaces.delete(space.id);
      if (wasWatching || completed) {
        const currentRow = sql.get`SELECT * FROM lib_spaces WHERE id=${space.id}`;
        if (currentRow) watchSpace(currentRow);
      }
    }
  }

  function rootCapacity(rootId) {
    const root = roots.get(rootId);
    check(root, 404, "Storage root not found.");
    try {
      const verified = verifyRoot(rootId);
      const stfs = fs.statfsSync(verified.realPath);
      const bsize = Number(stfs.bsize);
      const totalBytes = bsize * Number(stfs.blocks);
      const freeBytes = bsize * Number(stfs.bfree);
      const availableBytes = bsize * Number(stfs.bavail);
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      return {
        id: root.id,
        label: root.label,
        readOnly: root.readOnly,
        builtIn: root.builtIn,
        online: true,
        totalBytes,
        freeBytes,
        availableBytes,
        usedBytes,
      };
    } catch (err) {
      return {
        id: root.id,
        label: root.label,
        readOnly: root.readOnly,
        builtIn: root.builtIn,
        online: false,
        error: err?.status ? err.message : "Storage root unavailable.",
        totalBytes: null,
        freeBytes: null,
        availableBytes: null,
        usedBytes: null,
      };
    }
  }

  function spaceStorageSummary(space) {
    const binding = effectiveBinding(space);
    const isOverride = space.storageHostId !== null || space.storageRootId !== null;
    if (!isLocalHost(binding.storageHostId)) {
      const hostLabel = remoteHosts?.name?.(binding.storageHostId) ?? binding.storageHostId;
      return {
        spaceId: space.id,
        name: space.name,
        folderName: space.folderName,
        storageHostId: binding.storageHostId,
        storageRootId: binding.storageRootId,
        isOverride,
        moving: movingSpaces.has(space.id),
        online: false,
        remote: true,
        error: `${hostLabel} is offline`,
        logicalBytes: null,
        allocatedBytes: null,
        fileCount: null,
        datalessCount: 0,
        conflictCount: 0,
        hasDataless: false,
        hasConflicts: false,
      };
    }
    try {
      const stats = measureSpace(space);
      return {
        spaceId: space.id,
        name: space.name,
        folderName: space.folderName,
        storageHostId: binding.storageHostId,
        storageRootId: binding.storageRootId,
        isOverride,
        moving: movingSpaces.has(space.id),
        online: true,
        remote: false,
        logicalBytes: stats.logicalBytes,
        allocatedBytes: stats.allocatedBytes,
        fileCount: stats.fileCount,
        datalessCount: stats.datalessCount,
        conflictCount: stats.conflictCount,
        hasDataless: stats.datalessCount > 0,
        hasConflicts: stats.conflictCount > 0,
      };
    } catch (err) {
      return {
        spaceId: space.id,
        name: space.name,
        folderName: space.folderName,
        storageHostId: binding.storageHostId,
        storageRootId: binding.storageRootId,
        isOverride,
        moving: movingSpaces.has(space.id),
        online: false,
        remote: false,
        error: err?.status ? err.message : "Space folder unavailable.",
        logicalBytes: null,
        allocatedBytes: null,
        fileCount: null,
        datalessCount: 0,
        conflictCount: 0,
        hasDataless: false,
        hasConflicts: false,
      };
    }
  }

  function storageStatusSnapshot(spaces, { transport } = {}) {
    return {
      hostId: localHostId,
      defaults: getDefaultBinding(),
      roots: [...roots.keys()].map(id => rootCapacity(id)),
      spaces: spaces.map(sp => spaceStorageSummary(sp)),
      limits: {
        maxTextBytes: MAX_TEXT_BYTES,
        maxInlineReadBytes: MAX_INLINE_READ_BYTES,
        maxPatchChunkBytes: MAX_PATCH_CHUNK_BYTES,
        maxFilenameBytes: 255,
        filenameRules: "Cross-platform OneDrive-safe (no <>:\"/\\|?*, trailing dot/space, or Windows reserved names)",
      },
      transport: transport ?? { mode: "local", relayLimited: false, retryAt: null },
    };
  }

  function effectiveBinding(space) {
    const defaults = getDefaultBinding();
    return {
      storageHostId: space.storageHostId ?? defaults.storageHostId,
      storageRootId: space.storageRootId ?? defaults.storageRootId,
    };
  }

  function isLocalHost(hostId) {
    return !hostId || !localHostId || hostId === localHostId;
  }

  function ensurePrivateDir(dirPath) {
    if (!dirPath) throw fail(500, "Tet home directory unavailable.");
    if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    return dirPath;
  }

  function resolveAndVerifyStaging(root, rootRealPath, rootDev) {
    const dir = root.stagingDir ?? defaultStagingDir;
    check(dir, 503, `Configure stagingDir on the same filesystem as storage root '${root.id}'.`);
    ensurePrivateDir(dir);
    const st = fs.lstatSync(dir, { bigint: true });
    check(!st.isSymbolicLink() && st.isDirectory(), 403, "Staging path must be a real directory.");
    const realStage = fs.realpathSync(dir);
    check(!isSameOrInside(realStage, rootRealPath) && !isSameOrInside(rootRealPath, realStage), 403,
      "Staging directory must live outside the Space root.");
    if (String(st.dev) !== rootDev) {
      throw fail(503, `Configure stagingDir on the same filesystem as storage root '${root.id}'.`);
    }
    return realStage;
  }

  function verifyRoot(rootId, { requireWritable = false, createBuiltIn = false } = {}) {
    return verifyApprovedRoot(roots.get(rootId), { requireWritable, createBuiltIn });
  }

  function verifyApprovedRoot(root, { requireWritable = false, createBuiltIn = false } = {}) {
    if (!root) throw fail(404, "Storage root not found.", { code: "storage_root_missing" });
    const rootId = root.id;
    if (requireWritable && root.readOnly) throw fail(403, "Storage root is read-only.");
    if (createBuiltIn && root.builtIn && !fs.existsSync(root.path)) {
      fs.mkdirSync(root.path, { recursive: true, mode: 0o700 });
    }
    let st;
    try { st = fs.lstatSync(root.path, { bigint: true }); }
    catch (error) {
      if (error.code === "ENOENT") throw fail(404, "Storage root not found.", { code: "storage_root_missing" });
      throw fail(503, "Storage root unavailable.");
    }
    check(!st.isSymbolicLink() && st.isDirectory(), 403, "Storage root must be a real directory.");
    const realPath = fs.realpathSync(root.path);
    assertRootPathAllowed(realPath, { builtIn: root.builtIn });
    // Check both directions on every use, including after a mount or symlink change.
    const others = [roots, backupRoots, libraryRoots].filter(list => !list.has(rootId)).flatMap(list => [...list.values()]);
    for (const other of others) {
      const path = canonicalPath(other.path);
      check(!isSameOrInside(realPath, path) && !isSameOrInside(path, realPath), 403,
        "Backup, library and Space roots must be separate.");
    }

    // Verify dedicated mount points BEFORE pinning or writing, so an unmounted volume never writes to /.
    if (root.mountPath) {
      let mountSt, parentSt;
      try {
        mountSt = fs.lstatSync(root.mountPath, { bigint: true });
        parentSt = fs.lstatSync(dirname(root.mountPath), { bigint: true });
      } catch {
        throw fail(503, "Storage volume is not mounted.");
      }
      if (mountSt.isSymbolicLink() || !mountSt.isDirectory() || mountSt.dev === parentSt.dev) {
        throw fail(503, "Storage volume is not mounted.");
      }
    }
    if (root.requireDistinctMount && tetDir) {
      const homeSt = fs.lstatSync(tetDir, { bigint: true });
      if (st.dev === homeSt.dev) {
        throw fail(503, "Storage volume is not mounted.");
      }
    }

    const dev = String(st.dev);
    const ino = String(st.ino);
    const explicitPin = root.expectedDev !== undefined || root.expectedIno !== undefined;
    if (root.expectedDev !== undefined && dev !== root.expectedDev) {
      throw fail(503, "Storage volume changed or unmounted.");
    }
    if (root.expectedIno !== undefined && ino !== root.expectedIno) {
      throw fail(503, "Storage volume changed or unmounted.");
    }
    const recorded = sql.get`SELECT realPath, dev, ino FROM lib_storage_roots WHERE rootId=${rootId}`;
    if (!explicitPin && recorded && recorded.realPath === realPath) {
      if (recorded.dev !== dev || recorded.ino !== ino) {
        throw fail(503, "Storage volume changed or unmounted.");
      }
    } else if (explicitPin || !recorded || recorded.realPath !== realPath) {
      sql.run`INSERT INTO lib_storage_roots(rootId, realPath, dev, ino, updatedAt)
        VALUES (${rootId}, ${realPath}, ${dev}, ${ino}, ${new Date(now()).toISOString()})
        ON CONFLICT(rootId) DO UPDATE SET realPath=excluded.realPath, dev=excluded.dev, ino=excluded.ino, updatedAt=excluded.updatedAt`;
    }

    const stagingDir = requireWritable ? resolveAndVerifyStaging(root, realPath, dev) : null;
    if (stagingDir) {
      for (const other of others) {
        check(!isSameOrInside(stagingDir, canonicalPath(other.path)), 403, "Staging directory overlaps storage.");
      }
    }
    return { root, realPath, dev, ino, stagingDir };
  }

  // Names and sizes only, so the home can send again what was lost here.
  async function backupFiles(rootId) {
    const { realPath } = verifyApprovedRoot(backupRoots.get(rootId));
    const folder = join(realPath, "files");
    const held = [];
    for (const name of await fs.promises.readdir(folder).catch(e => { if (e.code === "ENOENT") return []; throw e; })) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue;
      const stat = await fs.promises.lstat(join(folder, name)).catch(e => { if (e.code !== "ENOENT") throw e; });
      if (stat?.isFile()) held.push([name, stat.size]);
    }
    return held;
  }

  // Backups never get a Space, an index entry, an undo copy or a read API.
  // With `libraryRootId` it adds to the recovery points and their files go to the library.
  async function writeBackup(rootId, path, stream, { signal, size, libraryRootId }) {
    const content = libraryRootId !== undefined && typeof path === "string" && path.startsWith("files/");
    check(backupRoots.has(rootId) && (libraryRootId === undefined || points && libraryRoots.has(libraryRootId)), 404, "Backup root not configured.");
    const root = content ? libraryRoots.get(libraryRootId) : backupRoots.get(rootId);
    const named = typeof path === "string" && (libraryRootId === undefined
      ? /^(?:home\/(?:tet\.sqlite|tasks\.db)|threads\/[a-f0-9]{64}\.json|files\/([a-f0-9]{64}))$/
      : /^(?:(?:files|databases)\/([a-f0-9]{64})|conversations\/[a-f0-9]{64}-([a-f0-9]{64})\.json|points\/\d{8}T\d{6}Z-([a-f0-9]{16})\.json)$/).exec(path);
    check(named, 400, "Invalid backup path.");
    const expected = named[1] ?? named[2] ?? named[3] ?? "";
    while (pruningBackupRoots.has(rootId)) {
      signal?.throwIfAborted();
      await pruningBackupRoots.get(rootId).catch(() => {});
    }
    signal?.throwIfAborted();
    activeBackupWrites.set(rootId, (activeBackupWrites.get(rootId) ?? 0) + 1);
    const { realPath, stagingDir } = (() => {
      try { return verifyApprovedRoot(root, { requireWritable: true }); }
      catch (err) {
        const next = (activeBackupWrites.get(rootId) ?? 1) - 1;
        if (next <= 0) activeBackupWrites.delete(rootId);
        else activeBackupWrites.set(rootId, next);
        throw err;
      }
    })();
    const temp = join(stagingDir, `upload-${randomUUID()}.part`);
    try {
      const digest = createHash("sha256");
      await pipeline(stream, async function* (chunks) {
        for await (const chunk of chunks) { digest.update(chunk); yield chunk; }
      }, fs.createWriteStream(temp, { flags: "wx", mode: 0o600 }), { signal });
      signal.throwIfAborted();
      check(fs.lstatSync(temp).size === size, 400, "Incomplete backup file.");
      check(digest.digest("hex").startsWith(expected), 409, "Backup file does not match its name.");
      const fresh = verifyApprovedRoot(root, { requireWritable: true });
      check(fresh.realPath === realPath && fresh.stagingDir === stagingDir, 409, "Storage root changed.");
      const { fullPath } = resolveTargetPath(realPath, path, { mustExist: false });
      if (path.startsWith("points/")) return await points.commit({ rootId, libraryRootId }, temp, basename(path), placeStagedFileAtomic);
      placeStagedFileAtomic(temp, fullPath);
      if (content) points.own(libraryRootId, expected);
    } finally {
      fs.rmSync(temp, { force: true });
      const next = (activeBackupWrites.get(rootId) ?? 1) - 1;
      if (next <= 0) activeBackupWrites.delete(rootId);
      else activeBackupWrites.set(rootId, next);
    }
  }

  // Remove files in `files/` that neither the current home snapshot nor any exported thread refers to.
  async function pruneBackup(rootId, signal) {
    signal?.throwIfAborted();
    const root = backupRoots.get(rootId);
    check(root, 404, "Backup root not configured.");
    check(!(activeBackupWrites.get(rootId) > 0) && !pruningBackupRoots.has(rootId), 409, "Backup write in progress.");
    const runPrune = async () => {
      const { realPath } = verifyApprovedRoot(root, { requireWritable: true });
      const filesDir = join(realPath, "files");
      const filesStat = await fs.promises.lstat(filesDir).catch(e => { if (e.code === "ENOENT") return null; throw e; });
      if (!filesStat) return [];
      check(!filesStat.isSymbolicLink() && filesStat.isDirectory(), 403, "Invalid backup files directory.");
      check(isSameOrInside(fs.realpathSync(filesDir), realPath), 403, "Backup files directory escapes backup root.");

      const homeDir = join(realPath, "home");
      const homeStat = await fs.promises.lstat(homeDir).catch(e => { if (e.code === "ENOENT") return null; throw e; });
      if (!homeStat) return [];
      check(!homeStat.isSymbolicLink() && homeStat.isDirectory(), 403, "Invalid backup home directory.");
      check(isSameOrInside(fs.realpathSync(homeDir), realPath), 403, "Backup home directory escapes backup root.");

      const dbPath = join(homeDir, "tet.sqlite");
      const dbStat = await fs.promises.lstat(dbPath).catch(e => { if (e.code === "ENOENT") return null; throw e; });
      if (!dbStat) return [];
      check(!dbStat.isSymbolicLink() && dbStat.isFile(), 403, "Invalid backup database.");

      const referenced = new Set();

      // Match tet/restore.mjs: keep every file referenced by `home/tet.sqlite` and every exported thread.
      {
        using db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
        const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
        if (has.get("lib_files") && has.get("lib_messages")) {
          const rows = db.prepare(`SELECT DISTINCT file.value->>'sha256' sha256
            FROM lib_files f JOIN lib_messages m USING(seq), json_each(m.body,'$.files') file
            WHERE f.bytes IS NULL AND file.value->>'id'=f.id`).all();
          for (const row of rows) {
            check(typeof row.sha256 === "string" && /^[a-f0-9]{64}$/.test(row.sha256), 409, "Invalid backup file reference.");
            referenced.add(row.sha256);
          }
        }
        // A delivered version can outlive its conversation. This may be the only copy of it in the backup.
        if (has.get("lib_revisions")) {
          for (const { sha256 } of db.prepare("SELECT DISTINCT data->>'sha256' sha256 FROM lib_revisions WHERE data->'stored' IS NOT NULL").all()) referenced.add(sha256);
        }
      }

      const threadsDir = join(realPath, "threads");
      const threadsStat = await fs.promises.lstat(threadsDir).catch(e => { if (e.code === "ENOENT") return null; throw e; });
      if (threadsStat) {
        check(!threadsStat.isSymbolicLink() && threadsStat.isDirectory(), 403, "Invalid backup threads directory.");
        check(isSameOrInside(fs.realpathSync(threadsDir), realPath), 403, "Backup threads directory escapes backup root.");
        for (const entry of await fs.promises.readdir(threadsDir, { withFileTypes: true })) {
          signal?.throwIfAborted();
          if (!/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
          const threadPath = join(threadsDir, entry.name);
          const stat = await fs.promises.lstat(threadPath);
          check(!stat.isSymbolicLink() && stat.isFile(), 403, "Invalid backup thread file.");
          const record = JSON.parse(await fs.promises.readFile(threadPath, "utf8"));
          check(Array.isArray(record?.messages), 409, "Invalid backup thread record.");
          for (const message of record.messages) {
            check(Array.isArray(message?.files), 409, "Invalid backup message files.");
            for (const file of message.files) {
              check(file && typeof file === "object", 409, "Invalid backup file entry.");
              if (file.missing === true && file.sha256 === undefined) continue;
              check(typeof file.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.sha256), 409, "Invalid backup file reference.");
              referenced.add(file.sha256);
            }
          }
        }
      }

      const fresh = verifyApprovedRoot(root, { requireWritable: true });
      check(fresh.realPath === realPath, 409, "Storage root changed.");

      const removed = [];
      for (const name of await fs.promises.readdir(filesDir)) {
        signal?.throwIfAborted();
        if (!/^[a-f0-9]{64}$/.test(name) || referenced.has(name)) continue;
        const target = join(filesDir, name);
        const stat = await fs.promises.lstat(target).catch(e => { if (e.code !== "ENOENT") throw e; });
        if (!stat?.isFile()) continue;
        await fs.promises.unlink(target).catch(e => { if (e.code !== "ENOENT") throw e; });
        removed.push(name);
      }
      return removed;
    };
    const promise = runPrune();
    pruningBackupRoots.set(rootId, promise);
    try {
      return await promise;
    } finally {
      if (pruningBackupRoots.get(rootId) === promise) pruningBackupRoots.delete(rootId);
    }
  }

  function resolveSpaceDir(space, { requireWritable = false } = {}) {
    if (requireWritable) check(!movingSpaces.has(space.id), 409, "This Space is moving to another storage root.");
    const binding = effectiveBinding(space);
    if (!isLocalHost(binding.storageHostId)) {
      throw fail(503, "Space files live on a remote storage host.");
    }
    const verified = verifyRoot(binding.storageRootId, { requireWritable, createBuiltIn: false });
    const folderName = validateSegment(space.folderName, { forWrite: false });
    const spaceDir = join(verified.realPath, folderName);
    let st;
    try { st = fs.lstatSync(spaceDir, { bigint: true }); }
    catch (error) {
      if (error.code === "ENOENT") throw fail(404, "Folder not found");
      throw fail(503, "Space folder unavailable.");
    }
    check(!st.isSymbolicLink() && st.isDirectory(), 403, "Space folder must be a real directory.");
    const realSpace = fs.realpathSync(spaceDir);
    check(isSameOrInside(realSpace, verified.realPath) && realSpace !== verified.realPath, 403,
      "Space folder escapes approved storage root.");
    return { ...verified, binding, spaceDir: realSpace };
  }

  function ensureSpaceFolder(space, { exclusive = false } = {}) {
    if (exclusive) check(!movingSpaces.has(space.id), 409, "This Space is moving to another storage root.");
    const binding = effectiveBinding(space);
    if (!isLocalHost(binding.storageHostId)) return null;
    if (!roots.has(binding.storageRootId)) return null;
    const verified = verifyRoot(binding.storageRootId, { requireWritable: true, createBuiltIn: !exclusive });
    const folderName = validateSegment(space.folderName, { forWrite: false });
    const spaceDir = join(verified.realPath, folderName);
    try {
      fs.mkdirSync(spaceDir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      check(!exclusive, 409, "Space folder already exists.");
      const existing = fs.lstatSync(spaceDir);
      check(!existing.isSymbolicLink() && existing.isDirectory(), 403, "Space folder must be a real directory.");
    }
    const realSpace = fs.realpathSync(spaceDir);
    check(isSameOrInside(realSpace, verified.realPath) && realSpace !== verified.realPath, 403,
      "Space folder escapes approved storage root.");
    if (exclusive) {
      unwatchSpace(space.id);
      reconcileSpace(space);
      watchSpace(space);
    }
    return realSpace;
  }

  // Finds a directory entry matching canonical NFC name, including NFD names created on macOS/Linux.
  function findDiskEntry(dirPath, canonicalName) {
    const exact = join(dirPath, canonicalName);
    try {
      const st = fs.lstatSync(exact, { bigint: true });
      return { fullPath: exact, diskName: canonicalName, stat: st };
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    try {
      for (const entry of fs.readdirSync(dirPath)) {
        if (entry.normalize("NFC") === canonicalName) {
          const fullPath = join(dirPath, entry);
          const st = fs.lstatSync(fullPath, { bigint: true });
          return { fullPath, diskName: entry, stat: st };
        }
      }
    } catch { /* parent may not exist yet */ }
    return { fullPath: exact, diskName: canonicalName, stat: null };
  }

  function assertNoCaseCollision(parentDir, canonicalName, excludeIno = null) {
    if (!fs.existsSync(parentDir)) return;
    const targetLower = canonicalName.normalize("NFC").toLowerCase();
    for (const entry of fs.readdirSync(parentDir)) {
      if (isIgnoredName(entry)) continue;
      const entryNfc = entry.normalize("NFC");
      if (entryNfc.toLowerCase() === targetLower && entryNfc !== canonicalName) {
        if (excludeIno !== null) {
          try {
            if (fs.lstatSync(join(parentDir, entry), { bigint: true }).ino === excludeIno) continue;
          } catch { /* ignore */ }
        }
        throw fail(409, "A file or folder with this name already exists (case conflict).");
      }
    }
  }

  function resolveTargetPath(spaceDir, relPath, { mustExist = false, allowDirectory = false } = {}) {
    if (!relPath) {
      check(allowDirectory, 400, "File path is required.");
      return { fullPath: spaceDir, stat: fs.lstatSync(spaceDir, { bigint: true }) };
    }
    const parts = relPath.split("/");
    let cur = spaceDir;
    let deepestExisting = spaceDir;
    let targetStat = null;
    for (let i = 0; i < parts.length; i++) {
      const { fullPath: next, stat: st } = findDiskEntry(cur, parts[i]);
      if (st) {
        check(!st.isSymbolicLink(), 403, "Symlinks are not allowed in Space folders.");
        if (i < parts.length - 1) {
          check(st.isDirectory(), 400, "Parent path is not a directory.");
        } else {
          targetStat = st;
        }
        deepestExisting = next;
        cur = next;
      } else {
        if (mustExist) throw fail(404, "File not found.");
        cur = next;
        for (let j = i + 1; j < parts.length; j++) cur = join(cur, parts[j]);
        break;
      }
    }
    const realExisting = fs.realpathSync(deepestExisting);
    check(isSameOrInside(realExisting, spaceDir), 403, "Path escapes Space folder.");
    return { fullPath: cur, stat: targetStat };
  }

  function placeStagedFileAtomic(tempPath, targetPath, { exclusive = false } = {}) {
    const parent = dirname(targetPath);
    if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (exclusive) {
      try {
        fs.linkSync(tempPath, targetPath);
        fs.unlinkSync(tempPath);
        return;
      } catch (err) {
        if (err?.code === "EEXIST") throw fail(409, "File already exists.");
        if (err?.code !== "EPERM" && err?.code !== "ENOTSUP" && err?.code !== "EOPNOTSUPP") throw err;
      }
    }
    // Same-filesystem staging guarantees an atomic rename with zero .partial files in Space folders.
    fs.renameSync(tempPath, targetPath);
  }

  function writeTempBytes(stagingDir, bytes) {
    const temp = join(stagingDir, `write-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
    fs.writeFileSync(temp, bytes, { mode: 0o600 });
    return temp;
  }

  // Per-path serialization for async operations (chunked uploads, async writes).
  const pathLocks = new Map();
  async function withPathLock(spaceId, relPath, fn) {
    const key = `${spaceId}\0${relPath.normalize("NFC").toLowerCase()}`;
    const prev = pathLocks.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise(resolveGate => { release = resolveGate; });
    const tail = prev.then(() => gate);
    pathLocks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (pathLocks.get(key) === tail) pathLocks.delete(key);
    }
  }

  // After-image text undo history (strictly inside NOSTREKA_HOME / tetDir).
  function recordUndo(spaceId, relPath, itemId, revisionId, bytes, mime, {
    createdAt = new Date(now()).toISOString(),
    preserved = false,
    created = false,
    deleted = false,
  } = {}) {
    if (!undoDir || !isTextMime(mime) || bytes.length > MAX_TEXT_BYTES) return;
    safeRevisionToken(revisionId);
    ensurePrivateDir(undoDir);
    const existing = sql.get`SELECT 1 FROM lib_space_undo WHERE revisionId=${revisionId}`;
    if (existing) return;
    const sha256 = sha256Buffer(bytes);
    const blobFile = `${revisionId}.txt`;
    const blobPath = join(undoDir, blobFile);
    const temp = `${blobPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    fs.writeFileSync(temp, bytes, { mode: 0o600 });
    fs.renameSync(temp, blobPath);
    sql.run`INSERT INTO lib_space_undo(spaceId, relPath, itemId, revisionId, sha256, size, mime, createdAt, blobFile, preserved, created, deleted)
      VALUES (${spaceId}, ${relPath}, ${itemId}, ${revisionId}, ${sha256}, ${bytes.length}, ${mime}, ${createdAt}, ${blobFile}, ${Number(preserved)}, ${Number(created)}, ${Number(deleted)})`;
    if (!preserved) pruneUndoForPath(spaceId, relPath);
  }

  function pruneUndoForPath(spaceId, relPath) {
    if (!undoDir) return;
    const cutoff = new Date(now() - UNDO_RETENTION_MS).toISOString();
    // Never prune migrated history (preserved=1); keep at least UNDO_MIN_KEEP non-preserved versions regardless of age.
    const rows = sql.all`SELECT seq, createdAt, blobFile FROM lib_space_undo
      WHERE spaceId=${spaceId} AND relPath=${relPath} AND preserved=0 ORDER BY seq DESC`;
    for (let i = UNDO_MIN_KEEP; i < rows.length; i++) {
      if (rows[i].createdAt < cutoff) {
        sql.run`DELETE FROM lib_space_undo WHERE seq=${rows[i].seq}`;
        fs.rmSync(join(undoDir, rows[i].blobFile), { force: true });
      }
    }
  }

  function pruneAllUndo() {
    if (!undoDir) return;
    const pairs = sql.all`SELECT DISTINCT spaceId, relPath FROM lib_space_undo WHERE preserved=0`;
    for (const { spaceId, relPath } of pairs) pruneUndoForPath(spaceId, relPath);
  }

  function recordArchiveBlob(spaceId, relPath, itemId, revisionId, bytes, mime, createdAt = new Date(now()).toISOString()) {
    if (!archiveDir || !bytes) return;
    safeRevisionToken(revisionId);
    ensurePrivateDir(archiveDir);
    const existing = sql.get`SELECT 1 FROM lib_space_archive WHERE revisionId=${revisionId}`;
    if (existing) return;
    const sha256 = sha256Buffer(bytes);
    const blobFile = `${revisionId}.bin`;
    const target = join(archiveDir, blobFile);
    if (!fs.existsSync(target)) {
      const temp = `${target}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
      fs.writeFileSync(temp, bytes, { mode: 0o600 });
      fs.renameSync(temp, target);
    }
    sql.run`INSERT INTO lib_space_archive(revisionId, spaceId, itemId, relPath, sha256, size, mime, createdAt, blobFile)
      VALUES (${revisionId}, ${spaceId}, ${itemId}, ${relPath}, ${sha256}, ${bytes.length}, ${mime}, ${createdAt}, ${blobFile})`;
  }

  function readArchiveBlob(spaceId, revisionId, { itemId = null, relPath = null } = {}) {
    if (!archiveDir) return null;
    if (typeof revisionId !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(revisionId)) return null;
    const row = sql.get`SELECT * FROM lib_space_archive WHERE revisionId=${revisionId} AND spaceId=${spaceId}`;
    if (!row) return null;
    if (itemId !== null && row.itemId !== itemId) return null;
    if (relPath !== null && row.relPath !== relPath) return null;
    const target = join(archiveDir, row.blobFile);
    if (!fs.existsSync(target)) return null;
    const bytes = fs.readFileSync(target);
    check(sha256Buffer(bytes) === row.sha256, 500, "Archived revision integrity check failed.");
    return { bytes, sha256: row.sha256, mime: row.mime, size: row.size, createdAt: row.createdAt, relPath: row.relPath, itemId: row.itemId };
  }

  function readUndoByRevision(spaceId, revisionId, expectedRelPath = null, { itemId = null } = {}) {
    if (typeof revisionId !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(revisionId)) return null;
    const row = itemId
      ? sql.get`SELECT * FROM lib_space_undo WHERE spaceId=${spaceId} AND itemId=${itemId} AND revisionId=${revisionId}`
      : expectedRelPath
        ? sql.get`SELECT * FROM lib_space_undo WHERE spaceId=${spaceId} AND relPath=${expectedRelPath} AND revisionId=${revisionId}`
        : sql.get`SELECT * FROM lib_space_undo WHERE spaceId=${spaceId} AND revisionId=${revisionId}`;
    if (!row || !undoDir) return null;
    const blobPath = join(undoDir, row.blobFile);
    if (!fs.existsSync(blobPath)) return null;
    const bytes = fs.readFileSync(blobPath);
    check(sha256Buffer(bytes) === row.sha256, 500, "Undo snapshot integrity check failed.");
    const binary = !isText(bytes, row.mime);
    return {
      spaceId: row.spaceId,
      path: row.relPath,
      itemId: row.itemId,
      revisionId: row.revisionId,
      sha256: row.sha256,
      size: row.size,
      mime: row.mime,
      createdAt: row.createdAt,
      bytes,
      binary,
      text: binary ? null : bytes.toString("utf8"),
    };
  }

  function listUndo(space, rawPath) {
    const relPath = normalizeRelPath(rawPath, { forWrite: false });
    return sql.all`SELECT revisionId, createdAt, size, sha256, mime FROM lib_space_undo
      WHERE spaceId=${space.id} AND relPath=${relPath} ORDER BY seq DESC`;
  }

  function readUndo(space, rawPath, revisionId) {
    const relPath = normalizeRelPath(rawPath, { forWrite: false });
    check(typeof revisionId === "string" && revisionId.length > 0, 400, "Revision ID is required.");
    const entry = readUndoByRevision(space.id, revisionId, relPath);
    check(entry, 404, "Undo version not found.");
    const { bytes: _bytes, ...rest } = entry;
    return rest;
  }

  function extRevision(st) {
    return `ext:${diskStamp(st)}:${st.size}`;
  }

  function checkAndPrepareConflict(space, spaceDir, relPath, fullPath, currentStat, baseRevisionId, preHashedSha = null) {
    if (baseRevisionId === null) {
      if (currentStat) throw fail(409, "File already exists.");
      return { existingRow: null };
    }
    check(typeof baseRevisionId === "string" && baseRevisionId.length > 0, 400, "baseRevisionId must be a string or null.");
    if (!currentStat || !currentStat.isFile()) {
      refreshSingleFile(space, spaceDir, relPath);
      throw fail(409, "File was removed or replaced on disk.");
    }
    if (isDataless(fullPath, currentStat)) {
      throw fail(409, "File is cloud-only and changed on disk.");
    }
    const row = sql.get`SELECT * FROM lib_space_files WHERE spaceId=${space.id} AND relPath=${relPath}`;
    if (baseRevisionId === extRevision(currentStat)) {
      return { existingRow: row && !row.deleted ? row : null };
    }
    const baseMatches = row && !row.deleted && row.revisionId === baseRevisionId && row.diskSize === Number(currentStat.size);
    if (!baseMatches) {
      refreshSingleFile(space, spaceDir, relPath);
      throw fail(409, "File changed on disk. Read the latest version before saving.");
    }
    if (row.sha256) {
      // Stream-hash in 256 KiB chunks so replacing >2 GiB files never exhausts Buffer limits
      // and metadata-only ctime bumps (chmod/xattr) do not cause spurious 409 conflicts.
      const actualSha = preHashedSha ?? sha256FileSync(fs, fullPath);
      if (actualSha !== row.sha256) {
        refreshSingleFile(space, spaceDir, relPath, { preReadSha: actualSha, stat: currentStat, fullPath });
        throw fail(409, "File changed on disk. Read the latest version before saving.");
      }
    } else if (row.diskMtimeNs !== diskStamp(currentStat)) {
      refreshSingleFile(space, spaceDir, relPath);
      throw fail(409, "File changed on disk. Read the latest version before saving.");
    }
    return { existingRow: row };
  }

  function refreshSingleFile(space, spaceDir, relPath, pre = null) {
    const existing = sql.get`SELECT * FROM lib_space_files WHERE spaceId=${space.id} AND relPath=${relPath}`;
    let fullPath = pre?.fullPath ?? null;
    let st = pre?.stat ?? null;
    if (!fullPath || !st) {
      try {
        const resolved = resolveTargetPath(spaceDir, relPath, { mustExist: true });
        fullPath = resolved.fullPath;
        st = resolved.stat;
      } catch {
        st = null;
      }
    }
    const timestamp = new Date(now()).toISOString();
    if (!st || st.isSymbolicLink() || !st.isFile() || isIgnoredName(basename(relPath)) || isConflictName(basename(relPath))) {
      if (existing && !existing.deleted) {
        sql.run`UPDATE lib_space_files SET deleted=1, words='', updatedAt=${timestamp}, changeSeq=${bumpSeq()}
          WHERE spaceId=${space.id} AND relPath=${relPath}`;
        invalidateVectors(existing.itemId);
        return true;
      }
      return false;
    }
    const dataless = isDataless(fullPath, st);
    const stamp = diskStamp(st);
    const size = Number(st.size);
    const mime = mimeForPath(relPath);
    if (dataless) {
      if (pre?.moved || !existing || existing.deleted || !existing.dataless || existing.diskMtimeNs !== stamp || existing.diskSize !== size) {
        // Keep the last known revision for recovery. Only matching hydrated bytes can confirm it.
        const known = existing && !existing.deleted ? existing : null;
        const itemId = known?.itemId ?? randomUUID();
        sql.run`INSERT INTO lib_space_files(spaceId, relPath, itemId, revisionId, diskMtimeNs, diskSize, sha256, mime, kind, searchable, dataless, words, updatedAt, deleted, changeSeq)
          VALUES (${space.id}, ${relPath}, ${itemId}, ${known?.revisionId ?? extRevision(st)}, ${stamp}, ${size}, ${known?.sha256 ?? null}, ${mime}, 'document', 'name', 1, '', ${timestamp}, 0, ${bumpSeq()})
          ON CONFLICT(spaceId, relPath) DO UPDATE SET itemId=excluded.itemId, revisionId=excluded.revisionId, diskMtimeNs=excluded.diskMtimeNs,
            diskSize=excluded.diskSize, sha256=excluded.sha256, mime=excluded.mime, dataless=1, words='', updatedAt=excluded.updatedAt,
            deleted=0, changeSeq=excluded.changeSeq`;
        invalidateVectors(itemId);
        return true;
      }
      return false;
    }
    // A direct rename can change ctime. Check the original stamp and make sure
    // the same inode, size and mtime arrived at the destination.
    const before = pre?.fromStat;
    const statUnchanged = Boolean(existing && !existing.deleted && !existing.dataless && existing.diskSize === size &&
      (before ? existing.diskMtimeNs === diskStamp(before) && before.ino === st.ino && before.mtimeNs === st.mtimeNs && before.size === st.size
        : existing.diskMtimeNs === stamp));
    const textEligible = isSearchableText(relPath, mime) && size <= MAX_TEXT_BYTES;
    // Never reuse a deleted tombstone's itemId (e.g. a new file created at a moved item's old path).
    const itemId = existing && !existing.deleted ? existing.itemId : randomUUID();

    if (textEligible) {
      if (statUnchanged && !pre?.moved && !pre?.preReadSha) return false;
      const bytes = pre?.preReadBytes ?? readFileNoFollow(fs, fullPath, { maxBytes: MAX_TEXT_BYTES }).bytes;
      const sha256 = pre?.preReadSha ?? sha256Buffer(bytes);
      const sameContent = existing && !existing.deleted && existing.mime === mime && existing.sha256 === sha256;
      if (sameContent && !existing.dataless && !pre?.moved) {
        // Content unchanged: refresh stat stamp only; never bump updatedAt, revisionId, or changeSeq.
        if (existing.diskMtimeNs !== stamp || existing.diskSize !== size) {
          sql.run`UPDATE lib_space_files SET diskMtimeNs=${stamp}, diskSize=${size}
            WHERE spaceId=${space.id} AND relPath=${relPath}`;
        }
        return false;
      }
      const text = bytes.toString("utf8");
      const words = fold(`${relPath}\n${text}`);
      const kind = mime === "text/markdown" ? "note" : "document";
      const revisionId = sameContent ? existing.revisionId : randomUUID();
      sql.run`INSERT INTO lib_space_files(spaceId, relPath, itemId, revisionId, diskMtimeNs, diskSize, sha256, mime, kind, searchable, dataless, words, updatedAt, deleted, changeSeq)
        VALUES (${space.id}, ${relPath}, ${itemId}, ${revisionId}, ${stamp}, ${size}, ${sha256}, ${mime}, ${kind}, 'text', 0, ${words}, ${timestamp}, 0, ${bumpSeq()})
        ON CONFLICT(spaceId, relPath) DO UPDATE SET itemId=excluded.itemId, revisionId=excluded.revisionId, diskMtimeNs=excluded.diskMtimeNs,
          diskSize=excluded.diskSize, sha256=excluded.sha256, mime=excluded.mime, kind=excluded.kind, searchable='text',
          dataless=0, words=excluded.words, updatedAt=excluded.updatedAt, deleted=0, changeSeq=excluded.changeSeq`;
      invalidateVectors(itemId);
      return true;
    }

    // Binary or >10 MiB file: never open during reconcile; preserve stable revisionId when bytes/stat match.
    if (statUnchanged && pre?.moved && existing.searchable === "name") {
      sql.run`UPDATE lib_space_files SET diskMtimeNs=${stamp}, mime=${mime}, kind='document', words=${fold(relPath)}
        WHERE spaceId=${space.id} AND relPath=${relPath}`;
      invalidateVectors(itemId);
      return true;
    }
    if (statUnchanged && !pre?.moved) {
      if (pre?.preReadSha) {
        if (existing.sha256 === pre.preReadSha) return false;
        if (!existing.sha256) {
          const rev = existing.revisionId.startsWith("ext:") ? randomUUID() : existing.revisionId;
          sql.run`UPDATE lib_space_files SET sha256=${pre.preReadSha}, revisionId=${rev}
            WHERE spaceId=${space.id} AND relPath=${relPath}`;
          return false;
        }
      } else {
        return false;
      }
    }
    if (pre?.preReadSha && existing && !existing.deleted && !existing.dataless && existing.sha256 === pre.preReadSha) {
      sql.run`UPDATE lib_space_files SET diskMtimeNs=${stamp}, diskSize=${size}
        WHERE spaceId=${space.id} AND relPath=${relPath}`;
      return false;
    }
    const revisionId = pre?.preReadSha ? randomUUID() : extRevision(st);
    const words = fold(relPath);
    sql.run`INSERT INTO lib_space_files(spaceId, relPath, itemId, revisionId, diskMtimeNs, diskSize, sha256, mime, kind, searchable, dataless, words, updatedAt, deleted, changeSeq)
      VALUES (${space.id}, ${relPath}, ${itemId}, ${revisionId}, ${stamp}, ${size}, ${pre?.preReadSha ?? null}, ${mime}, 'document', 'name', 0, ${words}, ${timestamp}, 0, ${bumpSeq()})
      ON CONFLICT(spaceId, relPath) DO UPDATE SET itemId=excluded.itemId, revisionId=excluded.revisionId, diskMtimeNs=excluded.diskMtimeNs,
        diskSize=excluded.diskSize, sha256=excluded.sha256, mime=excluded.mime, kind='document', searchable='name',
        dataless=0, words=excluded.words, updatedAt=excluded.updatedAt, deleted=0, changeSeq=excluded.changeSeq`;
    invalidateVectors(itemId);
    return true;
  }

  function folderRevision(st) {
    return `dir-${st.dev}-${st.ino}-${st.mtimeNs}`;
  }

  // Folders have no row of their own. An inode number alone can return for a new folder after a deletion.
  function folderItem(st) {
    return `dir-${st.ino}-${st.birthtimeNs}`;
  }

  // Paths this item had in this Space before moves made here, oldest first.
  function previousNames(spaceId, item, relPath) {
    const names = sql.all`SELECT relPath FROM lib_space_previous_names
      WHERE spaceId=${spaceId} AND item=${item} AND relPath<>${relPath} ORDER BY rowid`.map(row => row.relPath);
    return names.length ? { previousNames: names } : {};
  }

  // Runs after the rename, so an unreadable item loses only its earlier name and never fails the move.
  function rememberNames(space, spaceDir, fullPath, fromRel, toRel) {
    try {
      const st = fs.lstatSync(fullPath, { bigint: true });
      let item;
      if (st.isDirectory()) {
        item = folderItem(st);
        for (const rawName of fs.readdirSync(fullPath)) {
          const name = rawName.normalize("NFC");
          if (isIgnoredName(name) || isConflictName(name)) continue;
          rememberNames(space, spaceDir, join(fullPath, rawName), `${fromRel}/${name}`, `${toRel}/${name}`);
        }
      } else if (st.isFile()) {
        const find = () => sql.get`SELECT itemId FROM lib_space_files WHERE spaceId=${space.id} AND relPath=${toRel} AND deleted=0`;
        // A file added moments ago may not be indexed yet.
        if (!find()) refreshSingleFile(space, spaceDir, toRel, { stat: st, fullPath });
        item = find()?.itemId;
      }
      if (item) sql.run`INSERT OR REPLACE INTO lib_space_previous_names(spaceId, item, relPath) VALUES (${space.id}, ${item}, ${fromRel})`;
    } catch { /* see above */ }
  }

  function writablePath(relPath) {
    try { normalizeRelPath(relPath, { forWrite: true }); }
    catch { return false; }
    return true;
  }

  function canPreserveText(relPath, size, dataless) {
    return !!undoDir && !dataless && size <= MAX_TEXT_BYTES && isTextMime(mimeForPath(relPath)) && writablePath(relPath);
  }

  function readFolder(space, normDir, fullPath) {
    const entries = [];
    const conflicts = [];
    const seenCanonical = new Set();
    const names = fs.readdirSync(fullPath).sort((a, b) => a.normalize("NFC").localeCompare(b.normalize("NFC")));
    for (const rawName of names) {
      const name = rawName.normalize("NFC");
      if (isIgnoredName(name) || seenCanonical.has(name)) continue;
      const childPath = join(fullPath, rawName);
      let st;
      try { st = fs.lstatSync(childPath, { bigint: true }); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      seenCanonical.add(name);
      const relPath = normDir ? `${normDir}/${name}` : name;
      const mtimeMs = Number(st.mtimeNs / 1_000_000n);
      if (isConflictName(name)) {
        if (st.isFile()) {
          conflicts.push({ name, path: relPath, size: Number(st.size), mtimeMs, dataless: isDataless(childPath, st), revisionId: extRevision(st) });
        }
        continue;
      }
      if (st.isDirectory()) {
        entries.push({ name, path: relPath, kind: "directory", mtimeMs, revisionId: folderRevision(st),
          ...previousNames(space.id, folderItem(st), relPath) });
      } else if (st.isFile()) {
        const dataless = isDataless(childPath, st);
        const row = sql.get`SELECT revisionId, diskMtimeNs, diskSize, itemId FROM lib_space_files
          WHERE spaceId=${space.id} AND relPath=${relPath} AND deleted=0`;
        const revisionId = row && row.diskMtimeNs === diskStamp(st) && row.diskSize === Number(st.size)
          ? row.revisionId : extRevision(st);
        entries.push({
          name,
          path: relPath,
          kind: "file",
          size: Number(st.size),
          mtimeMs,
          mime: mimeForPath(relPath),
          dataless,
          canUndoDelete: canPreserveText(relPath, st.size, dataless),
          revisionId,
          ...(row?.itemId ? { itemId: row.itemId, ...legacyRef(space.id, "file", row.itemId, revisionId),
            ...previousNames(space.id, row.itemId, relPath) } : {}),
        });
      }
    }
    return { entries, conflicts };
  }

  // `recursive` adds the files of all subfolders as `nested`. An older host leaves that out.
  function list(space, rawDir = "", { recursive = false } = {}) {
    const normDir = normalizeRelPath(rawDir, { allowEmpty: true, forWrite: false });
    const { binding, spaceDir } = resolveSpaceDir(space, { requireWritable: false });
    const { fullPath, stat: dirStat } = resolveTargetPath(spaceDir, normDir, { mustExist: true, allowDirectory: true });
    check(dirStat && dirStat.isDirectory(), 400, "Target path is not a directory.");
    const { entries, conflicts } = readFolder(space, normDir, fullPath);
    const nested = [];
    let nestedTruncated = false;
    if (recursive) {
      const folders = entries.filter(entry => entry.kind === "directory").map(entry => entry.path);
      for (let read = 0; folders.length; read++) {
        if (read === MAX_NESTED_FOLDERS || nested.length >= MAX_NESTED_FILES) {
          nestedTruncated = true;
          break;
        }
        const path = folders.shift();
        let inside;
        // A folder can disappear or lose its permissions while the others are read.
        try { inside = readFolder(space, path, resolveTargetPath(spaceDir, path, { mustExist: true, allowDirectory: true }).fullPath); }
        catch { nestedTruncated = true; continue; }
        for (const entry of inside.entries) {
          if (entry.kind === "directory") folders.push(entry.path);
          else nested.push(entry);
        }
      }
    }
    return {
      path: normDir,
      folderName: space.folderName,
      storageHostId: binding.storageHostId,
      storageRootId: binding.storageRootId,
      trash: true,
      links: true,
      computer: computerInfo(),
      nameHistory: true,
      entries,
      conflicts,
      ...(recursive && { nested, ...(nestedTruncated && { nestedTruncated }) }),
    };
  }

  function localFile(space, rawPath) {
    const { spaceDir } = resolveSpaceDir(space);
    const relPath = normalizeRelPath(rawPath, { forWrite: false });
    const { fullPath, stat } = resolveTargetPath(spaceDir, relPath, { mustExist: true });
    check(stat.isFile(), 404, "File not found.");
    return fullPath;
  }

  function resolveItemPath(space, rawItemId) {
    check(typeof rawItemId === "string" && rawItemId.trim().length > 0 && rawItemId.length <= 128 && !rawItemId.includes("\0"),
      400, "Invalid item ID.");
    const itemId = rawItemId.trim();
    const row = sql.get`SELECT relPath, itemId, revisionId FROM lib_space_files
      WHERE spaceId=${space.id} AND itemId=${itemId} AND deleted=0 LIMIT 1`;
    check(row, 404, "File not found.");
    return row;
  }

  function stat(space, rawPath, { itemId = null } = {}) {
    const resolvedItem = itemId !== null && itemId !== undefined ? resolveItemPath(space, itemId) : null;
    const relPath = resolvedItem ? resolvedItem.relPath : normalizeRelPath(rawPath, { allowEmpty: true, forWrite: false });
    const { spaceDir } = resolveSpaceDir(space, { requireWritable: false });
    const { fullPath, stat: st } = resolveTargetPath(spaceDir, relPath, { mustExist: true, allowDirectory: !resolvedItem });
    const mtimeMs = Number(st.mtimeNs / 1_000_000n);
    if (st.isDirectory()) {
      return { path: relPath, name: relPath ? basename(relPath) : space.folderName, kind: "directory", mtimeMs, revisionId: folderRevision(st) };
    }
    check(st.isFile(), 404, "File not found.");
    const name = basename(relPath);
    const dataless = isDataless(fullPath, st);
    const conflict = isConflictName(name);
    const row = !conflict && sql.get`SELECT revisionId, diskMtimeNs, diskSize, itemId FROM lib_space_files
      WHERE spaceId=${space.id} AND relPath=${relPath} AND deleted=0`;
    const revisionId = row && row.diskMtimeNs === diskStamp(st) && row.diskSize === Number(st.size)
      ? row.revisionId : extRevision(st);
    return {
      path: relPath,
      name,
      kind: "file",
      size: Number(st.size),
      mtimeMs,
      mime: mimeForPath(relPath),
      dataless,
      conflict,
      revisionId,
      ...(row?.itemId ? { itemId: row.itemId, ...legacyRef(space.id, "file", row.itemId, revisionId) } : {}),
    };
  }

  function read(space, rawPath, { itemId = null, revisionId = null, allowHydrate = false, asBase64 = false, maxBytes = MAX_INLINE_READ_BYTES } = {}) {
    const resolvedItem = itemId !== null && itemId !== undefined ? resolveItemPath(space, itemId) : null;
    const relPath = resolvedItem ? resolvedItem.relPath : normalizeRelPath(rawPath, { forWrite: false });
    const { spaceDir, root } = resolveSpaceDir(space, { requireWritable: false });
    const { fullPath, stat: liveStat } = resolveTargetPath(spaceDir, relPath, { mustExist: false });
    const liveFile = Boolean(liveStat && liveStat.isFile());
    const liveName = basename(relPath);
    const liveIndexable = liveFile && !isConflictName(liveName) && !isIgnoredName(liveName);
    let liveRow = liveIndexable
      ? sql.get`SELECT itemId, revisionId, diskMtimeNs, diskSize, sha256 FROM lib_space_files
          WHERE spaceId=${space.id} AND relPath=${relPath} AND deleted=0`
      : null;
    let liveCurrentRevisionId = liveFile
      ? (liveRow && liveRow.diskMtimeNs === diskStamp(liveStat) && liveRow.diskSize === Number(liveStat.size)
        ? liveRow.revisionId : extRevision(liveStat))
      : null;
    let liveItemId = resolvedItem?.itemId ?? liveRow?.itemId ?? null;

    if (revisionId) {
      check(typeof revisionId === "string" && revisionId.length > 0 && revisionId.length <= 128 && !revisionId.includes("\0"),
        400, "Invalid revision ID.");
      if (resolvedItem) check(liveFile, 404, "File not found.");
      const stampChanged = !liveRow || liveRow.diskMtimeNs !== diskStamp(liveStat) || liveRow.diskSize !== Number(liveStat.size);
      if (liveIndexable && stampChanged && !isDataless(fullPath, liveStat) && (maxBytes === null || Number(liveStat.size) <= maxBytes)) {
        const { bytes: liveBytes, stat: openedLiveStat } = readFileNoFollow(fs, fullPath, { maxBytes });
        const liveSha = sha256Buffer(liveBytes);
        refreshSingleFile(space, spaceDir, relPath, { preReadBytes: liveBytes, preReadSha: liveSha, stat: openedLiveStat, fullPath });
        liveRow = sql.get`SELECT itemId, revisionId, diskMtimeNs, diskSize, sha256 FROM lib_space_files
          WHERE spaceId=${space.id} AND relPath=${relPath} AND deleted=0`;
        liveCurrentRevisionId = liveRow?.revisionId ?? extRevision(openedLiveStat);
        liveItemId = resolvedItem?.itemId ?? liveRow?.itemId ?? null;
      }
      const sameAsLive = liveFile && revisionId === liveCurrentRevisionId;
      if (!sameAsLive) {
        const undo = readUndoByRevision(space.id, revisionId, liveItemId ? null : relPath, { itemId: liveItemId });
        if (undo) {
          if (maxBytes !== null && undo.size > maxBytes) {
            throw fail(413, "File is too large for inline read. Use streamed download.");
          }
          const mime = undo.mime;
          const docItemId = undo.itemId ?? liveItemId;
          const versionMeta = liveCurrentRevisionId
            ? { currentRevisionId: liveCurrentRevisionId, isCurrent: undo.revisionId === liveCurrentRevisionId }
            : {};
          const base = {
            path: relPath,
            name: liveName,
            ...(docItemId ? { itemId: docItemId } : {}),
            ...legacyRef(space.id, "file", docItemId, revisionId, liveCurrentRevisionId),
            revisionId: undo.revisionId,
            ...versionMeta,
            mime,
            size: undo.size,
            sha256: undo.sha256,
          };
          return !undo.binary && !asBase64
            ? { ...base, text: undo.text }
            : { ...base, base64: undo.bytes.toString("base64") };
        }
        const archived = readArchiveBlob(space.id, revisionId, liveItemId ? { itemId: liveItemId } : { relPath });
        if (archived) {
          if (maxBytes !== null && archived.size > maxBytes) {
            throw fail(413, "File is too large for inline read. Use streamed download.");
          }
          const docItemId = archived.itemId ?? liveItemId;
          const versionMeta = liveCurrentRevisionId
            ? { currentRevisionId: liveCurrentRevisionId, isCurrent: revisionId === liveCurrentRevisionId }
            : {};
          return {
            path: relPath,
            name: liveName,
            ...(docItemId ? { itemId: docItemId } : {}),
            ...legacyRef(space.id, "file", docItemId, revisionId, liveCurrentRevisionId),
            revisionId,
            ...versionMeta,
            mime: archived.mime,
            size: archived.size,
            sha256: archived.sha256,
            base64: archived.bytes.toString("base64"),
          };
        }
      }
    }
    check(liveFile, 404, "File not found.");
    const st = liveStat;
    const dataless = isDataless(fullPath, st);
    if (dataless && !allowHydrate) {
      throw fail(409, "File is cloud-only. Open or download it explicitly to fetch from cloud.");
    }
    if (maxBytes !== null && Number(st.size) > maxBytes) {
      throw fail(413, "File is too large for inline read. Use streamed download.");
    }
    const { bytes, stat: openedStat } = readFileNoFollow(fs, fullPath, { maxBytes });
    const sha256 = sha256Buffer(bytes);
    const mime = mimeForPath(relPath);
    const name = liveName;
    let currentRevisionId;
    let currentItemId = resolvedItem?.itemId ?? null;
    if (!isConflictName(name) && !isIgnoredName(name)) {
      refreshSingleFile(space, spaceDir, relPath, { preReadBytes: bytes, preReadSha: sha256, stat: openedStat, fullPath });
      const row = sql.get`SELECT itemId, revisionId, sha256 FROM lib_space_files WHERE spaceId=${space.id} AND relPath=${relPath} AND deleted=0`;
      currentRevisionId = row?.revisionId;
      currentItemId ??= row?.itemId ?? null;
    }
    currentRevisionId ??= extRevision(openedStat);
    if (revisionId && revisionId !== currentRevisionId) throw fail(404, "Revision not found.");
    const base = {
      path: relPath,
      name,
      ...(currentItemId ? { itemId: currentItemId } : {}),
      ...legacyRef(space.id, "file", currentItemId, currentRevisionId),
      revisionId: currentRevisionId,
      ...(revisionId ? { currentRevisionId, isCurrent: true } : {}),
      mime,
      size: bytes.length,
      sha256,
    };
    if (root.readOnly || isConflictName(name)) base.readOnly = true;
    else if (!writablePath(relPath)) {
      base.readOnly = true;
      base.renameRequired = true;
    }
    return !asBase64 && isText(bytes, mime)
      ? { ...base, text: bytes.toString("utf8") }
      : { ...base, base64: bytes.toString("base64") };
  }

  // External writers bypass recordUndo. Capture their bytes under the same item before replacement.
  function preserveDiskText(space, relPath, fullPath, st, existing, itemId, { forDelete = false } = {}) {
    if (!st || !canPreserveText(relPath, st.size, isDataless(fullPath, st))) return;
    if (!forDelete && existing?.diskMtimeNs === diskStamp(st) && existing.diskSize === Number(st.size) &&
        sql.get`SELECT 1 FROM lib_space_undo WHERE revisionId=${existing.revisionId}`) return existing.revisionId;
    const { bytes, stat } = readFileNoFollow(fs, fullPath, { maxBytes: MAX_TEXT_BYTES });
    check(diskStamp(stat) === diskStamp(st), 409, "File changed on disk.");
    const revisionId = forDelete
      ? randomUUID()
      : (existing?.sha256 === sha256Buffer(bytes) ? existing.revisionId : randomUUID());
    recordUndo(space.id, relPath, itemId, revisionId, bytes, mimeForPath(relPath), { deleted: forDelete });
    return revisionId;
  }

  function writeSync(space, rawPath, { text, base64, bytes: rawBytes, baseRevisionId = null, preserveItemId = null } = {}) {
    const relPath = normalizeRelPath(rawPath, { forWrite: true });
    const { stagingDir, spaceDir } = resolveSpaceDir(space, { requireWritable: true });
    const { fullPath, stat: currentStat } = resolveTargetPath(spaceDir, relPath, { mustExist: false });
    check(!currentStat || currentStat.isFile(), 409, "Target path is a directory.");
    if (baseRevisionId === null) assertNoCaseCollision(dirname(fullPath), basename(relPath));

    let bytes;
    if (rawBytes !== undefined) {
      bytes = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
    } else if (typeof text === "string") {
      check(base64 === undefined, 400, "Provide text or base64, not both.");
      bytes = Buffer.from(text, "utf8");
    } else if (typeof base64 === "string") {
      bytes = Buffer.from(base64, "base64");
      check(bytes.toString("base64") === base64, 400, "Invalid base64.");
    } else {
      throw fail(400, "File content is required.");
    }

    const { existingRow } = checkAndPrepareConflict(space, spaceDir, relPath, fullPath, currentStat, baseRevisionId);
    const itemId = preserveItemId ?? existingRow?.itemId ?? randomUUID();
    const tempPath = writeTempBytes(stagingDir, bytes);
    try {
      preserveDiskText(space, relPath, fullPath, currentStat, existingRow, itemId);
      let beforeCommit = null;
      try { beforeCommit = fs.lstatSync(fullPath, { bigint: true }); } catch { /* not present */ }
      if (baseRevisionId === null) {
        if (beforeCommit) throw fail(409, "File already exists.");
      } else if (!beforeCommit || !currentStat || diskStamp(beforeCommit) !== diskStamp(currentStat) || beforeCommit.size !== currentStat.size) {
        throw fail(409, "File changed on disk. Read the latest version before saving.");
      }
      placeStagedFileAtomic(tempPath, fullPath, { exclusive: baseRevisionId === null });
    } catch (err) {
      fs.rmSync(tempPath, { force: true });
      throw err;
    }

    const committedStat = fs.lstatSync(fullPath, { bigint: true });
    const sha256 = sha256Buffer(bytes);
    const mime = mimeForPath(relPath);
    const kind = mime === "text/markdown" ? "note" : "document";
    const textEligible = isSearchableText(relPath, mime) && bytes.length <= MAX_TEXT_BYTES;
    const words = textEligible ? fold(`${relPath}\n${bytes.toString("utf8")}`) : fold(relPath);
    const revisionId = randomUUID();
    const timestamp = new Date(now()).toISOString();

    sql.run`INSERT INTO lib_space_files(spaceId, relPath, itemId, revisionId, diskMtimeNs, diskSize, sha256, mime, kind, searchable, dataless, words, updatedAt, deleted, changeSeq)
      VALUES (${space.id}, ${relPath}, ${itemId}, ${revisionId}, ${diskStamp(committedStat)}, ${Number(committedStat.size)}, ${sha256}, ${mime}, ${kind}, ${textEligible ? "text" : "name"}, 0, ${words}, ${timestamp}, 0, ${bumpSeq()})
      ON CONFLICT(spaceId, relPath) DO UPDATE SET itemId=excluded.itemId, revisionId=excluded.revisionId,
        diskMtimeNs=excluded.diskMtimeNs, diskSize=excluded.diskSize, sha256=excluded.sha256, mime=excluded.mime,
        kind=excluded.kind, searchable=excluded.searchable, dataless=0, words=excluded.words, updatedAt=excluded.updatedAt,
        deleted=0, changeSeq=excluded.changeSeq`;
    recordUndo(space.id, relPath, itemId, revisionId, bytes, mime, {
      createdAt: timestamp,
      created: baseRevisionId === null,
    });
    invalidateVectors(itemId);
    return { path: relPath, name: basename(relPath), itemId, revisionId, mime, size: bytes.length, sha256, updatedAt: timestamp };
  }

  async function write(space, rawPath, input) {
    const relPath = normalizeRelPath(rawPath, { forWrite: true });
    return withPathLock(space.id, relPath, () => writeSync(space, relPath, input));
  }

  function mkdir(space, rawPath) {
    const relPath = normalizeRelPath(rawPath, { forWrite: true });
    const { spaceDir } = resolveSpaceDir(space, { requireWritable: true });
    const { fullPath, stat: existing } = resolveTargetPath(spaceDir, relPath, { mustExist: false });
    if (existing) {
      check(existing.isDirectory(), 409, "A file already exists at this path.");
      return { path: relPath, name: basename(relPath), kind: "directory", created: false };
    }
    assertNoCaseCollision(dirname(fullPath), basename(relPath));
    fs.mkdirSync(fullPath, { recursive: true, mode: 0o700 });
    return { path: relPath, name: basename(relPath), kind: "directory", created: true };
  }

  // Rename and delete only change directory entries. Check the placeholder
  // stamp without reading cloud bytes or allowing a write over the placeholder.
  function checkItemRevision(space, spaceDir, relPath, fullPath, st, baseRevisionId, expectedKind) {
    if (expectedKind !== undefined) {
      check(expectedKind === "folder" || expectedKind === "file", 400, "Invalid item kind.");
      check(expectedKind === "folder" ? st.isDirectory() : st.isFile(), 409, "Item type changed on disk.");
    }
    if (st.isDirectory()) {
      check(baseRevisionId === folderRevision(st), 409, "Folder changed on disk.");
      return;
    }
    if (baseRevisionId === undefined) return;
    if (isDataless(fullPath, st)) {
      check(baseRevisionId === stat(space, relPath).revisionId, 409, "Cloud file changed on disk.");
    } else checkAndPrepareConflict(space, spaceDir, relPath, fullPath, st, baseRevisionId);
  }

  function move(space, rawFrom, rawTo, { baseRevisionId, expectedKind } = {}) {
    const fromRel = normalizeRelPath(rawFrom, { forWrite: false });
    const toRel = normalizeRelPath(rawTo, { forWrite: true });
    check(fromRel !== toRel, 400, "Source and destination paths are identical.");
    const { spaceDir } = resolveSpaceDir(space, { requireWritable: true });
    const { fullPath: fromFull, stat: fromStat } = resolveTargetPath(spaceDir, fromRel, { mustExist: true, allowDirectory: true });
    const { fullPath: toFull, stat: toStat } = resolveTargetPath(spaceDir, toRel, { mustExist: false });
    const caseOnlyRename = Boolean(toStat && fromRel.toLowerCase() === toRel.toLowerCase() && toStat.ino === fromStat.ino);
    if (!caseOnlyRename) {
      check(!toStat, 409, "Destination already exists.");
      assertNoCaseCollision(dirname(toFull), basename(toRel), fromStat.ino);
    }
    checkItemRevision(space, spaceDir, fromRel, fromFull, fromStat, baseRevisionId, expectedKind);
    const parent = dirname(toFull);
    if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    fs.renameSync(fromFull, toFull);

    const timestamp = new Date(now()).toISOString();
    if (fromStat.isFile()) {
      const existing = sql.get`SELECT * FROM lib_space_files WHERE spaceId=${space.id} AND relPath=${fromRel}`;
      if (existing) {
        sql.run`DELETE FROM lib_space_files WHERE spaceId=${space.id} AND relPath=${toRel}`;
        sql.run`UPDATE lib_space_files SET relPath=${toRel}, updatedAt=${timestamp}, changeSeq=${bumpSeq()}
          WHERE spaceId=${space.id} AND relPath=${fromRel}`;
        sql.run`UPDATE lib_space_undo SET relPath=${toRel} WHERE spaceId=${space.id} AND relPath=${fromRel}`;
        sql.run`UPDATE lib_space_archive SET relPath=${toRel} WHERE spaceId=${space.id} AND relPath=${fromRel}`;
      }
      refreshSingleFile(space, spaceDir, toRel, { moved: true, fromStat });
    } else {
      const prefix = `${fromRel}/`;
      for (const row of sql.all`SELECT relPath FROM lib_space_files WHERE spaceId=${space.id}`) {
        if (!row.relPath.startsWith(prefix)) continue;
        const nextRel = `${toRel}/${row.relPath.slice(prefix.length)}`;
        sql.run`DELETE FROM lib_space_files WHERE spaceId=${space.id} AND relPath=${nextRel}`;
        sql.run`UPDATE lib_space_files SET relPath=${nextRel}, updatedAt=${timestamp}, changeSeq=${bumpSeq()}
          WHERE spaceId=${space.id} AND relPath=${row.relPath}`;
        sql.run`UPDATE lib_space_undo SET relPath=${nextRel} WHERE spaceId=${space.id} AND relPath=${row.relPath}`;
        sql.run`UPDATE lib_space_archive SET relPath=${nextRel} WHERE spaceId=${space.id} AND relPath=${row.relPath}`;
        refreshSingleFile(space, spaceDir, nextRel, { moved: true });
      }
    }
    rememberNames(space, spaceDir, toFull, fromRel, toRel);
    // The revision to move it back with. A file that nobody has read yet is known by its stamp, which the rename has
    // changed, and that one stays good after the first reading. A file that is gone again already fails nothing.
    let revisionId;
    try {
      const there = stat(space, toRel);
      revisionId = there.revisionId.startsWith("ext:") && !there.dataless ? extRevision(fs.lstatSync(toFull, { bigint: true })) : there.revisionId;
    } catch {}
    return { from: fromRel, to: toRel, revisionId };
  }

  function moveAcrossSpaces(fromSpace, toSpace, itemId) {
    const row = sql.get`SELECT * FROM lib_space_files WHERE spaceId=${fromSpace.id} AND itemId=${itemId} AND deleted=0`;
    if (!row) return false;
    const { spaceDir: fromDir } = resolveSpaceDir(fromSpace, { requireWritable: true });
    const { spaceDir: toDir, stagingDir: toStaging } = resolveSpaceDir(toSpace, { requireWritable: true });
    const { fullPath: fromFull, stat: fromStat } = resolveTargetPath(fromDir, row.relPath, { mustExist: true });
    check(fromStat && fromStat.isFile(), 404, "File not found.");
    const { fullPath: toFull, stat: toStat } = resolveTargetPath(toDir, row.relPath, { mustExist: false });
    check(!toStat, 409, "This Space already has a file with this name. Rename one of them and try again.");
    assertNoCaseCollision(dirname(toFull), basename(row.relPath));
    const parent = dirname(toFull);
    if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    try {
      fs.renameSync(fromFull, toFull);
    } catch (err) {
      if (err?.code !== "EXDEV") throw err;
      // Stage cross-root copy in destination root's same-FS staging dir outside the Space folder.
      const staged = join(toStaging, `move-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
      try {
        fs.copyFileSync(fromFull, staged);
        fs.renameSync(staged, toFull);
        fs.unlinkSync(fromFull);
      } catch (copyErr) {
        fs.rmSync(staged, { force: true });
        throw copyErr;
      }
    }
    const timestamp = new Date(now()).toISOString();
    const movedStat = fs.lstatSync(toFull, { bigint: true });
    // Leave a deleted tombstone in the old Space so change-feed readers without access to toSpace drop it.
    sql.run`UPDATE lib_space_files SET deleted=1, words='', updatedAt=${timestamp}, changeSeq=${bumpSeq()}
      WHERE spaceId=${fromSpace.id} AND relPath=${row.relPath}`;
    sql.run`INSERT INTO lib_space_files(spaceId, relPath, itemId, revisionId, diskMtimeNs, diskSize, sha256, mime, kind, searchable, dataless, words, updatedAt, deleted, changeSeq)
      VALUES (${toSpace.id}, ${row.relPath}, ${row.itemId}, ${row.revisionId}, ${diskStamp(movedStat)}, ${Number(movedStat.size)}, ${row.sha256}, ${row.mime}, ${row.kind}, ${row.searchable}, ${row.dataless}, ${row.words}, ${timestamp}, 0, ${bumpSeq()})
      ON CONFLICT(spaceId, relPath) DO UPDATE SET itemId=excluded.itemId, revisionId=excluded.revisionId,
        diskMtimeNs=excluded.diskMtimeNs, diskSize=excluded.diskSize, sha256=excluded.sha256, mime=excluded.mime,
        kind=excluded.kind, searchable=excluded.searchable, dataless=excluded.dataless, words=excluded.words,
        updatedAt=excluded.updatedAt, deleted=0, changeSeq=excluded.changeSeq`;
    sql.run`UPDATE lib_space_undo SET spaceId=${toSpace.id} WHERE spaceId=${fromSpace.id} AND itemId=${itemId}`;
    sql.run`UPDATE lib_space_archive SET spaceId=${toSpace.id} WHERE spaceId=${fromSpace.id} AND itemId=${itemId}`;
    sql.run`UPDATE lib_file_migrations SET spaceId=${toSpace.id}, updatedAt=${timestamp} WHERE itemId=${itemId}`;
    invalidateVectors(itemId);
    return true;
  }

  const deleteConfirmTokens = new Map();
  const deletionOps = new Map();
  const DELETE_TOKEN_TTL_MS = 30 * 60 * 1000;
  const MAX_DELETE_TOKENS = 256;
  const MAX_DELETION_OPS = 512;

  function pruneDeleteState() {
    const cutoff = now() - DELETE_TOKEN_TTL_MS;
    for (const [k, v] of deleteConfirmTokens) {
      if (v.createdAt < cutoff) deleteConfirmTokens.delete(k);
    }
    while (deleteConfirmTokens.size > MAX_DELETE_TOKENS) {
      const oldest = deleteConfirmTokens.keys().next().value;
      deleteConfirmTokens.delete(oldest);
    }
    for (const [k, v] of deletionOps) {
      if (v.updatedAt < cutoff) deletionOps.delete(k);
    }
    while (deletionOps.size > MAX_DELETION_OPS) {
      const oldest = deletionOps.keys().next().value;
      deletionOps.delete(oldest);
    }
  }

  function capPaths(paths, limit = 5) {
    return { count: paths.length, paths: paths.slice(0, limit) };
  }

  function walkTargetTree(relPath, fullPath, st) {
    const entries = new Map();
    let files = 0;
    let folders = 0;
    let bytes = 0;
    let textsKept = 0;

    if (!st.isDirectory()) {
      const ignored = isIgnoredName(basename(relPath));
      const size = Number(st.size);
      const kind = st.isSymbolicLink() ? "symlink" : "file";
      entries.set(relPath, { kind, size, mtimeNs: String(st.mtimeNs), ino: String(st.ino), ignored, fullPath });
      files = 1;
      bytes = size;
      if (kind === "file" && canPreserveText(relPath, st.size, isDataless(fullPath, st))) textsKept = 1;
      return { entries, summary: { files, folders, bytes, textsKept } };
    }

    entries.set(relPath, { kind: "directory", size: 0, mtimeNs: String(st.mtimeNs), ino: String(st.ino), ignored: false, fullPath });
    function walk(dirFull, dirRel) {
      let names;
      try { names = fs.readdirSync(dirFull).sort((a, b) => a.normalize("NFC").localeCompare(b.normalize("NFC"))); }
      catch { return; }
      for (const rawName of names) {
        const name = rawName.normalize("NFC");
        const childFull = join(dirFull, rawName);
        const childRel = `${dirRel}/${name}`;
        let childSt;
        try { childSt = fs.lstatSync(childFull, { bigint: true }); } catch { continue; }
        const ignored = isIgnoredName(name);
        if (childSt.isSymbolicLink()) {
          entries.set(childRel, { kind: "symlink", size: 0, mtimeNs: String(childSt.mtimeNs), ino: String(childSt.ino), ignored, fullPath: childFull });
          if (!ignored) files++;
        } else if (childSt.isDirectory()) {
          entries.set(childRel, { kind: "directory", size: 0, mtimeNs: String(childSt.mtimeNs), ino: String(childSt.ino), ignored, fullPath: childFull });
          if (!ignored) folders++;
          walk(childFull, childRel);
        } else if (childSt.isFile()) {
          const size = Number(childSt.size);
          entries.set(childRel, { kind: "file", size, mtimeNs: String(childSt.mtimeNs), ino: String(childSt.ino), ignored, fullPath: childFull });
          if (!ignored) {
            files++;
            bytes += size;
            if (canPreserveText(childRel, childSt.size, isDataless(childFull, childSt))) textsKept++;
          }
        }
      }
    }
    walk(fullPath, relPath);
    return { entries, summary: { files, folders, bytes, textsKept } };
  }

  function issueConfirmToken(spaceId, relPath, kind, tree) {
    pruneDeleteState();
    const token = randomUUID();
    deleteConfirmTokens.set(token, {
      token,
      spaceId,
      relPath,
      kind,
      entries: tree.entries,
      summary: tree.summary,
      createdAt: now(),
    });
    return token;
  }

  function diffManifests(confirmedEntries, liveEntries, rootRelPath) {
    const added = [];
    const modified = [];
    const removed = [];
    for (const [p, live] of liveEntries) {
      if (live.ignored) continue;
      const prev = confirmedEntries.get(p);
      if (!prev) {
        added.push(p);
      } else if (p !== rootRelPath || live.kind !== "directory") {
        if (prev.kind !== live.kind || (live.kind !== "directory" && (prev.size !== live.size || prev.mtimeNs !== live.mtimeNs || prev.ino !== live.ino))) {
          modified.push(p);
        }
      }
    }
    for (const [p, prev] of confirmedEntries) {
      if (prev.ignored) continue;
      if (!liveEntries.has(p)) removed.push(p);
    }
    return {
      added: capPaths(added),
      modified: capPaths(modified),
      removed: capPaths(removed),
    };
  }

  function collectTextSnapshotsForDelete(space, relPath, fullPath, st) {
    const snapshots = [];
    function captureFile(fileRel, fileFull, fileSt) {
      if (!fileSt || !fileSt.isFile() || !canPreserveText(fileRel, fileSt.size, isDataless(fileFull, fileSt))) return;
      try {
        const { bytes, stat: readSt } = readFileNoFollow(fs, fileFull, { maxBytes: MAX_TEXT_BYTES });
        if (diskStamp(readSt) !== diskStamp(fileSt)) return;
        const existing = sql.get`SELECT itemId FROM lib_space_files WHERE spaceId=${space.id} AND relPath=${fileRel}`;
        snapshots.push({
          relPath: fileRel,
          itemId: existing?.itemId ?? randomUUID(),
          bytes,
          mime: mimeForPath(fileRel),
        });
      } catch {
        // Best-effort text capture inside a folder; primary file revision was already checked.
      }
    }
    if (!st.isDirectory()) {
      captureFile(relPath, fullPath, st);
      return snapshots;
    }
    function walk(dirFull, dirRel) {
      let names;
      try { names = fs.readdirSync(dirFull); } catch { return; }
      for (const rawName of names) {
        const name = rawName.normalize("NFC");
        if (isIgnoredName(name)) continue;
        const childFull = join(dirFull, rawName);
        const childRel = `${dirRel}/${name}`;
        let childSt;
        try { childSt = fs.lstatSync(childFull, { bigint: true }); } catch { continue; }
        if (childSt.isSymbolicLink()) continue;
        if (childSt.isDirectory()) walk(childFull, childRel);
        else if (childSt.isFile()) captureFile(childRel, childFull, childSt);
      }
    }
    walk(fullPath, relPath);
    return snapshots;
  }

  function commitDeletedTextSnapshots(spaceId, snapshots, timestamp) {
    let singleRevisionId;
    for (const snap of snapshots) {
      const revisionId = randomUUID();
      recordUndo(spaceId, snap.relPath, snap.itemId, revisionId, snap.bytes, snap.mime, {
        createdAt: timestamp,
        deleted: true,
      });
      singleRevisionId ??= revisionId;
    }
    return singleRevisionId;
  }

  function markDeletedInIndex(spaceId, relPath, isDirectory, timestamp) {
    if (isDirectory) {
      const prefix = `${relPath}/`;
      for (const row of sql.all`SELECT relPath, itemId FROM lib_space_files WHERE spaceId=${spaceId} AND deleted=0`) {
        if (row.relPath === relPath || row.relPath.startsWith(prefix)) {
          sql.run`UPDATE lib_space_files SET deleted=1, words='', updatedAt=${timestamp}, changeSeq=${bumpSeq()}
            WHERE spaceId=${spaceId} AND relPath=${row.relPath}`;
          invalidateVectors(row.itemId);
        }
      }
    } else {
      const existing = sql.get`SELECT itemId FROM lib_space_files WHERE spaceId=${spaceId} AND relPath=${relPath}`;
      if (existing) {
        sql.run`UPDATE lib_space_files SET deleted=1, words='', updatedAt=${timestamp}, changeSeq=${bumpSeq()}
          WHERE spaceId=${spaceId} AND relPath=${relPath}`;
        invalidateVectors(existing.itemId);
      }
    }
  }

  async function trash(space, rawPath, { baseRevisionId, expectedKind, operationId = null } = {}) {
    const relPath = normalizeRelPath(rawPath, { forWrite: false });
    return withPathLock(space.id, relPath, async () => {
      pruneDeleteState();
      if (operationId) {
        const existingOp = deletionOps.get(operationId);
        if (existingOp && existingOp.spaceId === space.id && existingOp.relPath === relPath && existingOp.state === "done") {
          return existingOp.result;
        }
        deletionOps.set(operationId, { state: "running", spaceId: space.id, relPath, result: null, updatedAt: now() });
      }
      try {
        const { spaceDir } = resolveSpaceDir(space, { requireWritable: true });
        const { fullPath, stat: st } = resolveTargetPath(spaceDir, relPath, { mustExist: true, allowDirectory: true });
        checkItemRevision(space, spaceDir, relPath, fullPath, st, baseRevisionId, expectedKind);
        const isDir = st.isDirectory();
        check(isDir || st.isFile(), 404, "File not found.");
        const snapshots = collectTextSnapshotsForDelete(space, relPath, fullPath, st);
        let trashResult;
        try {
          trashResult = await trashItem(fullPath, { fs, now });
        } catch (err) {
          if (err?.code === "TRASH_UNAVAILABLE" || err?.code === "TRASH_FAILED") {
            const tree = walkTargetTree(relPath, fullPath, st);
            const confirmToken = issueConfirmToken(space.id, relPath, isDir ? "folder" : "file", tree);
            const result = {
              outcome: "not-trashed",
              path: relPath,
              reason: err.reason || "failed",
              detail: err.message,
              computer: computerInfo(),
              summary: tree.summary,
              confirmToken,
            };
            if (operationId) {
              deletionOps.set(operationId, { state: "done", spaceId: space.id, relPath, result, updatedAt: now() });
            }
            return result;
          }
          throw err;
        }
        const timestamp = new Date(now()).toISOString();
        const undoRevisionId = isDir ? undefined : commitDeletedTextSnapshots(space.id, snapshots, timestamp);
        if (isDir) commitDeletedTextSnapshots(space.id, snapshots, timestamp);
        markDeletedInIndex(space.id, relPath, isDir, timestamp);
        const result = {
          outcome: "trashed",
          path: relPath,
          computer: computerInfo(),
          location: trashResult?.location || trashResult?.trashDir || trashResult?.trashPath || "Trash",
          ...(trashResult?.trashKind ? { trashKind: trashResult.trashKind } : {}),
          ...(undoRevisionId ? { undoRevisionId } : {}),
        };
        if (operationId) {
          deletionOps.set(operationId, { state: "done", spaceId: space.id, relPath, result, updatedAt: now() });
        }
        return result;
      } catch (err) {
        if (operationId) deletionOps.delete(operationId);
        throw err;
      }
    });
  }

  function deletePreview(space, rawPath, { expectedKind } = {}) {
    const relPath = normalizeRelPath(rawPath, { forWrite: false });
    const { spaceDir } = resolveSpaceDir(space, { requireWritable: true });
    const { fullPath, stat: st } = resolveTargetPath(spaceDir, relPath, { mustExist: true, allowDirectory: true });
    if (expectedKind !== undefined) {
      check(expectedKind === "folder" || expectedKind === "file", 400, "Invalid item kind.");
      check(expectedKind === "folder" ? st.isDirectory() : st.isFile(), 409, "Item type changed on disk.");
    }
    const isDir = st.isDirectory();
    check(isDir || st.isFile(), 404, "File not found.");
    const tree = walkTargetTree(relPath, fullPath, st);
    const confirmToken = issueConfirmToken(space.id, relPath, isDir ? "folder" : "file", tree);
    return {
      path: relPath,
      computer: computerInfo(),
      summary: tree.summary,
      confirmToken,
    };
  }

  async function deletePermanently(space, rawPath, { confirmToken, operationId = null } = {}) {
    const relPath = normalizeRelPath(rawPath, { forWrite: false });
    return withPathLock(space.id, relPath, async () => {
      pruneDeleteState();
      if (operationId) {
        const existingOp = deletionOps.get(operationId);
        if (existingOp && existingOp.spaceId === space.id && existingOp.relPath === relPath && existingOp.state === "done") {
          return existingOp.result;
        }
        deletionOps.set(operationId, { state: "running", spaceId: space.id, relPath, result: null, updatedAt: now() });
      }
      try {
        const { spaceDir } = resolveSpaceDir(space, { requireWritable: true });
        const { fullPath, stat: st } = resolveTargetPath(spaceDir, relPath, { mustExist: true, allowDirectory: true });
        const isDir = st.isDirectory();
        check(isDir || st.isFile(), 404, "File not found.");
        const liveTree = walkTargetTree(relPath, fullPath, st);
        const confirmed = typeof confirmToken === "string" ? deleteConfirmTokens.get(confirmToken) : null;
        if (!confirmed || confirmed.spaceId !== space.id || confirmed.relPath !== relPath || confirmed.kind !== (isDir ? "folder" : "file")) {
          const freshToken = issueConfirmToken(space.id, relPath, isDir ? "folder" : "file", liveTree);
          const result = {
            outcome: "changed",
            path: relPath,
            added: capPaths([]),
            modified: capPaths([]),
            removed: capPaths([]),
            summary: liveTree.summary,
            confirmToken: freshToken,
          };
          if (operationId) deletionOps.delete(operationId);
          return result;
        }

        const diff = diffManifests(confirmed.entries, liveTree.entries, relPath);
        if (diff.added.count > 0 || diff.modified.count > 0) {
          deleteConfirmTokens.delete(confirmToken);
          const freshToken = issueConfirmToken(space.id, relPath, isDir ? "folder" : "file", liveTree);
          const result = {
            outcome: "changed",
            path: relPath,
            added: diff.added,
            modified: diff.modified,
            removed: diff.removed,
            summary: liveTree.summary,
            confirmToken: freshToken,
          };
          if (operationId) deletionOps.delete(operationId);
          return result;
        }

        const timestamp = new Date(now()).toISOString();
        if (!isDir) {
          const currentSt = fs.lstatSync(fullPath, { bigint: true });
          const expectedEntry = liveTree.entries.get(relPath);
          if (!currentSt.isFile() || String(currentSt.ino) !== expectedEntry.ino || Number(currentSt.size) !== expectedEntry.size || String(currentSt.mtimeNs) !== expectedEntry.mtimeNs) {
            deleteConfirmTokens.delete(confirmToken);
            const againTree = walkTargetTree(relPath, fullPath, currentSt);
            const freshToken = issueConfirmToken(space.id, relPath, "file", againTree);
            const result = {
              outcome: "changed",
              path: relPath,
              added: capPaths([]),
              modified: capPaths([relPath]),
              removed: capPaths([]),
              summary: againTree.summary,
              confirmToken: freshToken,
            };
            if (operationId) deletionOps.delete(operationId);
            return result;
          }
          const snapshots = collectTextSnapshotsForDelete(space, relPath, fullPath, currentSt);
          fs.unlinkSync(fullPath);
          const undoRevisionId = commitDeletedTextSnapshots(space.id, snapshots, timestamp);
          markDeletedInIndex(space.id, relPath, false, timestamp);
          deleteConfirmTokens.delete(confirmToken);
          const result = {
            outcome: "deleted",
            path: relPath,
            ...(undoRevisionId ? { undoRevisionId } : {}),
          };
          if (operationId) {
            deletionOps.set(operationId, { state: "done", spaceId: space.id, relPath, result, updatedAt: now() });
          }
          return result;
        }

        // Folder: bottom-up verified unlink + rmdir so any concurrent new/modified file survives.
        const filesToDelete = [];
        const dirsToDelete = [];
        for (const [p, entry] of liveTree.entries) {
          if (entry.kind === "directory") dirsToDelete.push([p, entry]);
          else filesToDelete.push([p, entry]);
        }
        const deletedFiles = [];
        for (const [p, entry] of filesToDelete) {
          let curSt;
          try { curSt = fs.lstatSync(entry.fullPath, { bigint: true }); }
          catch (err) {
            if (err?.code === "ENOENT") { deletedFiles.push(p); continue; }
            continue;
          }
          if (!entry.ignored) {
            if (String(curSt.ino) !== entry.ino || Number(curSt.size) !== entry.size || String(curSt.mtimeNs) !== entry.mtimeNs) {
              continue;
            }
          }
          const snaps = (!entry.ignored && curSt.isFile()) ? collectTextSnapshotsForDelete(space, p, entry.fullPath, curSt) : [];
          try {
            fs.unlinkSync(entry.fullPath);
            if (snaps.length) commitDeletedTextSnapshots(space.id, snaps, timestamp);
            deletedFiles.push(p);
          } catch { /* leave intact if busy/denied */ }
        }
        dirsToDelete.sort((a, b) => b[0].split("/").length - a[0].split("/").length);
        for (const [, entry] of dirsToDelete) {
          try { fs.rmdirSync(entry.fullPath); } catch { /* leave non-empty dirs intact */ }
        }

        for (const p of deletedFiles) {
          markDeletedInIndex(space.id, p, false, timestamp);
        }
        deleteConfirmTokens.delete(confirmToken);
        if (fs.existsSync(fullPath)) {
          let remaining = 0;
          try {
            const remSt = fs.lstatSync(fullPath, { bigint: true });
            remaining = walkTargetTree(relPath, fullPath, remSt).summary.files;
          } catch { remaining = 0; }
          const result = { outcome: "partial", path: relPath, remaining };
          if (operationId) {
            deletionOps.set(operationId, { state: "done", spaceId: space.id, relPath, result, updatedAt: now() });
          }
          return result;
        }
        markDeletedInIndex(space.id, relPath, true, timestamp);
        const result = { outcome: "deleted", path: relPath };
        if (operationId) {
          deletionOps.set(operationId, { state: "done", spaceId: space.id, relPath, result, updatedAt: now() });
        }
        return result;
      } catch (err) {
        if (operationId) deletionOps.delete(operationId);
        throw err;
      }
    });
  }

  function deletionStatus(space, { operationId = null, path: rawPath } = {}) {
    pruneDeleteState();
    const relPath = normalizeRelPath(rawPath, { forWrite: false });
    const { spaceDir } = resolveSpaceDir(space, { requireWritable: false });
    let exists = false;
    try {
      resolveTargetPath(spaceDir, relPath, { mustExist: true, allowDirectory: true });
      exists = true;
    } catch (err) {
      if (err?.status !== 404) throw err;
    }
    if (operationId) {
      const op = deletionOps.get(operationId);
      if (op && op.spaceId === space.id && op.relPath === relPath) {
        return {
          state: op.state,
          exists,
          ...(op.result ? { result: op.result } : {}),
        };
      }
    }
    return {
      state: exists ? "not-done" : "unknown",
      exists,
    };
  }

  function listDeletedTexts(space, { cursor = null, limit = 100 } = {}) {
    const capped = Math.max(1, Math.min(200, Number(limit) || 100));
    const cursorSeq = cursor !== null && cursor !== undefined ? Number(cursor) : null;
    const rows = cursorSeq !== null && Number.isSafeInteger(cursorSeq)
      ? sql.all`SELECT seq, relPath, revisionId, createdAt, size, mime FROM lib_space_undo
          WHERE spaceId=${space.id} AND deleted=1 AND seq < ${cursorSeq} ORDER BY seq DESC LIMIT ${capped + 1}`
      : sql.all`SELECT seq, relPath, revisionId, createdAt, size, mime FROM lib_space_undo
          WHERE spaceId=${space.id} AND deleted=1 ORDER BY seq DESC LIMIT ${capped + 1}`;
    const hasMore = rows.length > capped;
    const page = hasMore ? rows.slice(0, capped) : rows;
    return {
      rows: page.map(row => ({
        path: row.relPath,
        revisionId: row.revisionId,
        deletedAt: row.createdAt,
        size: row.size,
        mime: row.mime,
      })),
      next: hasMore ? page[page.length - 1].seq : null,
      computer: computerInfo(),
    };
  }

  function suggestFreeName(parentDir, fileName) {
    const ext = extname(fileName);
    const stem = ext ? fileName.slice(0, -ext.length) : fileName;
    let existing = new Set();
    try {
      existing = new Set(fs.readdirSync(parentDir).map(n => n.normalize("NFC").toLowerCase()));
    } catch { /* parent doesn't exist yet */ }
    for (let i = 2; i <= 1000; i++) {
      const candidate = `${stem}-${i}${ext}`;
      if (!existing.has(candidate.normalize("NFC").toLowerCase())) return candidate;
    }
    return `${stem}-${randomBytes(2).toString("hex")}${ext}`;
  }

  function remove(space, rawPath, { baseRevisionId, expectedKind, recursive = false } = {}) {
    const relPath = normalizeRelPath(rawPath, { forWrite: false });
    const { spaceDir } = resolveSpaceDir(space, { requireWritable: true });
    const { fullPath, stat: st } = resolveTargetPath(spaceDir, relPath, { mustExist: true, allowDirectory: true });
    const timestamp = new Date(now()).toISOString();
    checkItemRevision(space, spaceDir, relPath, fullPath, st, baseRevisionId, expectedKind);
    if (st.isDirectory()) {
      const children = fs.readdirSync(fullPath).filter(name => !isIgnoredName(name));
      check(recursive || children.length === 0, 409, "Directory is not empty.");
      const snapshots = collectTextSnapshotsForDelete(space, relPath, fullPath, st);
      fs.rmSync(fullPath, { recursive: true, force: false });
      commitDeletedTextSnapshots(space.id, snapshots, timestamp);
      markDeletedInIndex(space.id, relPath, true, timestamp);
      return { path: relPath, removed: true };
    }
    check(st.isFile(), 404, "File not found.");
    const existing = sql.get`SELECT itemId, revisionId, sha256 FROM lib_space_files WHERE spaceId=${space.id} AND relPath=${relPath}`;
    const undoRevisionId = preserveDiskText(space, relPath, fullPath, st, existing, existing?.itemId ?? randomUUID(), { forDelete: true });
    fs.unlinkSync(fullPath);
    if (existing) {
      sql.run`UPDATE lib_space_files SET deleted=1, words='', updatedAt=${timestamp}, changeSeq=${bumpSeq()}
        WHERE spaceId=${space.id} AND relPath=${relPath}`;
      invalidateVectors(existing.itemId);
    }
    return { path: relPath, removed: true, undoRevisionId };
  }

  function restoreUndoSync(space, rawPath, revisionId, { baseRevisionId = null, toPath = undefined } = {}) {
    const origRelPath = normalizeRelPath(rawPath, { forWrite: false });
    const snapshot = readUndoByRevision(space.id, revisionId, origRelPath);
    check(snapshot, 404, "Undo version not found.");
    if (toPath !== undefined) {
      const destRelPath = normalizeRelPath(toPath, { forWrite: true });
      const { spaceDir } = resolveSpaceDir(space, { requireWritable: true });
      const { fullPath, stat: existingStat } = resolveTargetPath(spaceDir, destRelPath, { mustExist: false, allowDirectory: true });
      const parentDir = dirname(fullPath);
      const fileName = basename(destRelPath);
      let collided = Boolean(existingStat);
      if (!collided && fs.existsSync(parentDir)) {
        const key = fileName.normalize("NFC").toLowerCase();
        for (const name of fs.readdirSync(parentDir)) {
          if (name.normalize("NFC").toLowerCase() === key) { collided = true; break; }
        }
      }
      if (collided) {
        return {
          outcome: "exists",
          path: destRelPath,
          suggestedName: suggestFreeName(parentDir, fileName),
        };
      }
      const written = writeSync(space, destRelPath, {
        bytes: snapshot.bytes,
        baseRevisionId: null,
        preserveItemId: destRelPath === origRelPath ? snapshot.itemId : null,
      });
      return { outcome: "restored", ...written };
    }
    const relPath = normalizeRelPath(rawPath, { forWrite: true });
    return writeSync(space, relPath, { bytes: snapshot.bytes, baseRevisionId, preserveItemId: snapshot.itemId });
  }

  async function restoreUndo(space, rawPath, revisionId, { baseRevisionId = null, toPath = undefined } = {}) {
    const lockPath = normalizeRelPath(toPath !== undefined ? toPath : rawPath, { forWrite: true });
    return withPathLock(space.id, lockPath, () => restoreUndoSync(space, rawPath, revisionId, { baseRevisionId, toPath }));
  }

  function countRetainedVersions(spaceId) {
    const undoCount = sql.get`SELECT count(*) AS n FROM lib_space_undo WHERE spaceId=${spaceId}`?.n ?? 0;
    const archiveCount = sql.get`SELECT count(*) AS n FROM lib_space_archive WHERE spaceId=${spaceId}`?.n ?? 0;
    return Number(undoCount) + Number(archiveCount);
  }

  function spaceStats(space) {
    const { spaceDir } = resolveSpaceDir(space, { requireWritable: false });
    let fileCount = 0;
    try {
      for (const name of fs.readdirSync(spaceDir)) {
        if (!isIgnoredName(name)) fileCount++;
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    return {
      fileCount,
      versions: countRetainedVersions(space.id),
      computer: computerInfo(),
      folder: spaceDir,
    };
  }

  function cleanupSpaceBlobs(spaceId, { deleteRows = false } = {}) {
    if (undoDir) {
      for (const row of sql.all`SELECT blobFile FROM lib_space_undo WHERE spaceId=${spaceId}`) {
        fs.rmSync(join(undoDir, row.blobFile), { force: true });
      }
    }
    if (archiveDir) {
      for (const row of sql.all`SELECT blobFile FROM lib_space_archive WHERE spaceId=${spaceId}`) {
        fs.rmSync(join(archiveDir, row.blobFile), { force: true });
      }
    }
    if (deleteRows) {
      links.forget(spaceId);
      sql.run`DELETE FROM lib_space_undo WHERE spaceId=${spaceId}`;
      sql.run`DELETE FROM lib_space_archive WHERE spaceId=${spaceId}`;
      sql.run`DELETE FROM lib_space_files WHERE spaceId=${spaceId}`;
      sql.run`DELETE FROM lib_space_previous_names WHERE spaceId=${spaceId}`;
    }
  }

  // Binary Range reads (opening the final file with O_NOFOLLOW to prevent TOCTOU symlink swaps).
  function statForHttp(space, rawPath) {
    const info = stat(space, rawPath);
    check(info.kind === "file", 404, "File not found.");
    return info;
  }

  function openRange(space, rawPath, { rangeHeader = null, allowHydrate = true } = {}) {
    const relPath = normalizeRelPath(rawPath, { forWrite: false });
    const { spaceDir } = resolveSpaceDir(space, { requireWritable: false });
    const { fullPath, stat: lstat } = resolveTargetPath(spaceDir, relPath, { mustExist: true });
    check(lstat && lstat.isFile(), 404, "File not found.");
    const dataless = isDataless(fullPath, lstat);
    if (dataless && !allowHydrate) {
      throw fail(409, "File is cloud-only. Open or download it explicitly to fetch from cloud.");
    }
    // Check Range satisfiability BEFORE opening the file descriptor so a 416 never opens a stream.
    parseRangeHeader(rangeHeader, Number(lstat.size));

    const fd = openNoFollow(fs, fullPath);
    let st;
    try {
      st = fs.fstatSync(fd, { bigint: true });
      check(st.isFile(), 403, "Target path must be a regular file.");
      const totalSize = Number(st.size);
      const mime = mimeForPath(relPath);
      const name = basename(relPath);
      const row = sql.get`SELECT revisionId, diskMtimeNs, diskSize FROM lib_space_files
        WHERE spaceId=${space.id} AND relPath=${relPath} AND deleted=0`;
      const revisionId = row && row.diskMtimeNs === diskStamp(st) && row.diskSize === totalSize
        ? row.revisionId : extRevision(st);
      const range = parseRangeHeader(rangeHeader, totalSize);
      if (range) {
        return {
          status: 206,
          path: relPath,
          name,
          mime,
          revisionId,
          start: range.start,
          end: range.end,
          length: range.length,
          totalSize,
          contentRange: `bytes ${range.start}-${range.end}/${totalSize}`,
          stream: fs.createReadStream(fullPath, { fd, autoClose: true, start: range.start, end: range.end }),
        };
      }
      return {
        status: 200,
        path: relPath,
        name,
        mime,
        revisionId,
        start: 0,
        end: totalSize > 0 ? totalSize - 1 : 0,
        length: totalSize,
        totalSize,
        contentRange: null,
        stream: fs.createReadStream(fullPath, { fd, autoClose: true }),
      };
    } catch (err) {
      fs.closeSync(fd);
      throw err;
    }
  }

  // Resumable chunked uploads staged on the root's filesystem outside the Space folder.
  const uploadLocks = new Map();
  async function withUploadLock(uploadId, fn) {
    const prev = uploadLocks.get(uploadId) ?? Promise.resolve();
    let release;
    const gate = new Promise(r => { release = r; });
    const tail = prev.then(() => gate);
    uploadLocks.set(uploadId, tail);
    await prev;
    try { return await fn(); }
    finally {
      release();
      if (uploadLocks.get(uploadId) === tail) uploadLocks.delete(uploadId);
    }
  }

  function startUpload(space, input = {}) {
    check(input && typeof input === "object" && !Array.isArray(input), 400, "Invalid upload request.");
    const { path: rawPath, baseRevisionId = null, size = null, sha256 = null } = input;
    const relPath = normalizeRelPath(rawPath, { forWrite: true });
    if (size !== null) check(Number.isSafeInteger(size) && size >= 0, 400, "Invalid upload size.");
    if (sha256 !== null) check(typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256), 400, "Invalid SHA-256 hex digest.");
    const { stagingDir, spaceDir } = resolveSpaceDir(space, { requireWritable: true });
    const { fullPath, stat: existing } = resolveTargetPath(spaceDir, relPath, { mustExist: false });
    check(!existing || existing.isFile(), 409, "Target path is a directory.");
    if (baseRevisionId === null) {
      check(!existing, 409, "File already exists.");
      assertNoCaseCollision(dirname(fullPath), basename(relPath));
    }

    const uploadId = randomUUID();
    const tempPath = join(stagingDir, `upload-${uploadId}.part`);
    fs.writeFileSync(tempPath, Buffer.alloc(0), { mode: 0o600 });
    const timestamp = new Date(now()).toISOString();
    sql.run`INSERT INTO lib_space_uploads(uploadId, spaceId, relPath, baseRevisionId, expectedSize, expectedSha256, receivedBytes, tempPath, status, createdAt, updatedAt)
      VALUES (${uploadId}, ${space.id}, ${relPath}, ${baseRevisionId}, ${size}, ${sha256}, 0, ${tempPath}, 'open', ${timestamp}, ${timestamp})`;
    return { uploadId, spaceId: space.id, path: relPath, offset: 0, expectedSize: size, expectedSha256: sha256, status: "open" };
  }

  // A free name in a folder for a file from somebody who may not replace anything.
  function freePath(space, folder, name) {
    const fileName = sanitizeFileName(name.split(/[/\\]/).pop());
    const { spaceDir } = resolveSpaceDir(space);
    const { fullPath } = resolveTargetPath(spaceDir, folder, { mustExist: true, allowDirectory: true });
    const taken = fs.readdirSync(fullPath).some(entry => entry.normalize("NFC").toLowerCase() === fileName.toLowerCase());
    return [folder, taken ? suggestFreeName(fullPath, fileName) : fileName].filter(Boolean).join("/");
  }

  function uploadStatus(space, uploadId) {
    check(typeof uploadId === "string" && uploadId.length > 0, 400, "Upload ID is required.");
    const row = sql.get`SELECT * FROM lib_space_uploads WHERE uploadId=${uploadId} AND spaceId=${space.id}`;
    check(row, 404, "Upload not found.");
    let offset = row.receivedBytes;
    if (row.status === "open") {
      try {
        offset = fs.lstatSync(row.tempPath).size;
      } catch {
        throw fail(404, "Upload staging file missing.");
      }
      if (offset !== row.receivedBytes) {
        sql.run`UPDATE lib_space_uploads SET receivedBytes=${offset} WHERE uploadId=${uploadId}`;
      }
    }
    return {
      uploadId: row.uploadId,
      spaceId: row.spaceId,
      path: row.relPath,
      offset,
      expectedSize: row.expectedSize,
      expectedSha256: row.expectedSha256,
      status: row.status,
      ...(row.committedRevisionId ? { revisionId: row.committedRevisionId } : {}),
    };
  }

  async function appendUploadChunk(space, uploadId, offset, data, { signal, maxChunkBytes = MAX_PATCH_CHUNK_BYTES } = {}) {
    check(!movingSpaces.has(space.id), 409, "This Space is moving to another storage root.");
    check(Number.isSafeInteger(offset) && offset >= 0, 400, "Invalid upload offset.");
    return withUploadLock(uploadId, async () => {
      const row = sql.get`SELECT * FROM lib_space_uploads WHERE uploadId=${uploadId} AND spaceId=${space.id}`;
      check(row, 404, "Upload not found.");
      check(row.status === "open", 409, "Upload is no longer open.");
      let st;
      try { st = fs.lstatSync(row.tempPath); }
      catch { throw fail(404, "Upload staging file missing."); }
      check(st.isFile() && !st.isSymbolicLink(), 403, "Invalid upload staging file.");
      if (offset !== st.size) {
        throw fail(409, "Upload offset mismatch.", { offset: st.size });
      }
      let written = st.size;
      let chunkTotal = 0;
      if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (maxChunkBytes !== null && buf.length > maxChunkBytes) throw fail(413, "Upload chunk is too large.");
        if (row.expectedSize !== null && written + buf.length > row.expectedSize) {
          throw fail(413, "Upload exceeds declared size.");
        }
        fs.appendFileSync(row.tempPath, buf);
        written += buf.length;
      } else if (data && typeof data[Symbol.asyncIterator] === "function") {
        const fd = fs.openSync(row.tempPath, "a", 0o600);
        try {
          for await (const chunk of data) {
            signal?.throwIfAborted();
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            chunkTotal += buf.length;
            if (maxChunkBytes !== null && chunkTotal > maxChunkBytes) {
              throw fail(413, "Upload chunk is too large.");
            }
            if (row.expectedSize !== null && written + buf.length > row.expectedSize) {
              throw fail(413, "Upload exceeds declared size.");
            }
            if (buf.length) {
              fs.writeSync(fd, buf);
              written += buf.length;
            }
          }
        } finally {
          fs.closeSync(fd);
        }
      } else {
        throw fail(400, "Upload chunk payload is required.");
      }
      const timestamp = new Date(now()).toISOString();
      sql.run`UPDATE lib_space_uploads SET receivedBytes=${written}, updatedAt=${timestamp} WHERE uploadId=${uploadId}`;
      return { uploadId, offset: written };
    });
  }

  async function commitUpload(space, uploadId, input = {}) {
    check(typeof uploadId === "string" && uploadId.length > 0, 400, "Upload ID is required.");
    check(input && typeof input === "object" && !Array.isArray(input), 400, "Invalid commit request.");
    const { sha256 = null, baseRevisionId, keepBoth = false } = input;
    if (sha256 !== null && sha256 !== undefined) {
      check(typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256), 400, "Invalid SHA-256 hex digest.");
    }
    return withUploadLock(uploadId, async () => {
      const row = sql.get`SELECT * FROM lib_space_uploads WHERE uploadId=${uploadId} AND spaceId=${space.id}`;
      check(row, 404, "Upload not found.");
      const place = async (attempt = 0) => {
        try {
          return await commit();
        } catch (error) {
          // The name was free when the upload started and has been taken since.
          if (!keepBoth || error.status !== 409 || attempt >= 20) throw error;
          const next = freePath(space, dirname(row.relPath).replace(/^\.$/, ""), basename(row.relPath));
          if (next === row.relPath) throw error;
          sql.run`UPDATE lib_space_uploads SET relPath=${next} WHERE uploadId=${uploadId}`;
          row.relPath = next;
          return place(attempt + 1);
        }
      };
      const expectedSha = sha256 ?? row.expectedSha256;
      check(expectedSha, 400, "SHA-256 digest is required to commit an upload.");
      if (row.status === "committed") {
        check(expectedSha === row.expectedSha256, 409, "Upload already committed with a different digest.");
        return {
          path: row.relPath,
          name: basename(row.relPath),
          revisionId: row.committedRevisionId,
          sha256: row.expectedSha256,
          size: row.receivedBytes,
          idempotent: true,
        };
      }
      check(row.status === "open", 409, "Upload is no longer open.");
      let stagedStat;
      try { stagedStat = fs.lstatSync(row.tempPath); }
      catch { throw fail(404, "Upload staging file missing."); }
      check(stagedStat.isFile() && !stagedStat.isSymbolicLink(), 403, "Invalid upload staging file.");
      if (row.expectedSize !== null && stagedStat.size !== row.expectedSize) {
        throw fail(400, "Upload size does not match expected size.");
      }
      const actualSha = await sha256File(fs, row.tempPath);
      check(actualSha === expectedSha, 400, "Upload SHA-256 mismatch.");

      return place();
      function commit() { return withPathLock(space.id, row.relPath, async () => {
        const { spaceDir } = resolveSpaceDir(space, { requireWritable: true });
        const { fullPath, stat: currentStat } = resolveTargetPath(spaceDir, row.relPath, { mustExist: false });
        check(!currentStat || currentStat.isFile(), 409, "Target path is a directory.");
        const effectiveBase = baseRevisionId !== undefined ? baseRevisionId : row.baseRevisionId;
        if (effectiveBase === null) assertNoCaseCollision(dirname(fullPath), basename(row.relPath));

        // Async-hash current target file if replacing a large existing file so the event loop stays responsive.
        let existingTargetSha = null;
        if (effectiveBase !== null && currentStat?.isFile() && !isDataless(fullPath, currentStat)) {
          const existingRow = sql.get`SELECT sha256 FROM lib_space_files WHERE spaceId=${space.id} AND relPath=${row.relPath}`;
          if (existingRow?.sha256) existingTargetSha = await sha256File(fs, fullPath);
        }
        const { stat: freshStat } = resolveTargetPath(spaceDir, row.relPath, { mustExist: false });
        const { existingRow } = checkAndPrepareConflict(space, spaceDir, row.relPath, fullPath, freshStat, effectiveBase, existingTargetSha);

        const mime = mimeForPath(row.relPath);
        const textEligible = isSearchableText(row.relPath, mime) && stagedStat.size <= MAX_TEXT_BYTES;
        const textBytes = textEligible ? fs.readFileSync(row.tempPath) : null;
        const itemId = existingRow?.itemId ?? randomUUID();
        if (freshStat) {
          check(currentStat && diskStamp(currentStat) === diskStamp(freshStat), 409, "File changed during upload.");
          preserveDiskText(space, row.relPath, fullPath, freshStat, existingRow, itemId);
          const { stat } = resolveTargetPath(spaceDir, row.relPath, { mustExist: false });
          check(stat && diskStamp(stat) === diskStamp(freshStat), 409, "File changed during upload.");
        }
        placeStagedFileAtomic(row.tempPath, fullPath, { exclusive: effectiveBase === null });

        const committedStat = fs.lstatSync(fullPath, { bigint: true });
        const kind = mime === "text/markdown" ? "note" : "document";
        const words = textBytes ? fold(`${row.relPath}\n${textBytes.toString("utf8")}`) : fold(row.relPath);
        const revisionId = randomUUID();
        const timestamp = new Date(now()).toISOString();

        sql.run`INSERT INTO lib_space_files(spaceId, relPath, itemId, revisionId, diskMtimeNs, diskSize, sha256, mime, kind, searchable, dataless, words, updatedAt, deleted, changeSeq)
          VALUES (${space.id}, ${row.relPath}, ${itemId}, ${revisionId}, ${diskStamp(committedStat)}, ${Number(committedStat.size)}, ${actualSha}, ${mime}, ${kind}, ${textEligible ? "text" : "name"}, 0, ${words}, ${timestamp}, 0, ${bumpSeq()})
          ON CONFLICT(spaceId, relPath) DO UPDATE SET itemId=excluded.itemId, revisionId=excluded.revisionId,
            diskMtimeNs=excluded.diskMtimeNs, diskSize=excluded.diskSize, sha256=excluded.sha256, mime=excluded.mime,
            kind=excluded.kind, searchable=excluded.searchable, dataless=0, words=excluded.words, updatedAt=excluded.updatedAt,
            deleted=0, changeSeq=excluded.changeSeq`;
        if (textBytes) {
          recordUndo(space.id, row.relPath, itemId, revisionId, textBytes, mime, {
            createdAt: timestamp,
            created: effectiveBase === null,
          });
        }
        invalidateVectors(itemId);
        sql.run`UPDATE lib_space_uploads SET status='committed', receivedBytes=${Number(committedStat.size)},
          expectedSha256=${actualSha}, committedRevisionId=${revisionId}, updatedAt=${timestamp}
          WHERE uploadId=${uploadId}`;
        return {
          path: row.relPath,
          name: basename(row.relPath),
          itemId,
          revisionId,
          mime,
          sha256: actualSha,
          size: Number(committedStat.size),
        };
      }); }
    });
  }

  async function abortUpload(space, uploadId) {
    check(typeof uploadId === "string" && uploadId.length > 0, 400, "Upload ID is required.");
    return withUploadLock(uploadId, () => {
      const row = sql.get`SELECT * FROM lib_space_uploads WHERE uploadId=${uploadId} AND spaceId=${space.id}`;
      check(row, 404, "Upload not found.");
      if (row.status === "open") {
        fs.rmSync(row.tempPath, { force: true });
      }
      sql.run`DELETE FROM lib_space_uploads WHERE uploadId=${uploadId}`;
      return { aborted: true };
    });
  }

  function cleanupStaleStaging() {
    const cutoff = new Date(now() - STALE_UPLOAD_MS).toISOString();
    for (const row of sql.all`SELECT uploadId, tempPath, status FROM lib_space_uploads WHERE updatedAt < ${cutoff}`) {
      if (row.status === "open") fs.rmSync(row.tempPath, { force: true });
      sql.run`DELETE FROM lib_space_uploads WHERE uploadId=${row.uploadId}`;
    }
    const stagingDirs = new Set([defaultStagingDir, ...[...roots.values()].map(r => r.stagingDir)].filter(Boolean));
    const cutoffMs = now() - STALE_UPLOAD_MS;
    for (const dir of stagingDirs) {
      try {
        for (const name of fs.readdirSync(dir)) {
          if (!name.startsWith("write-") && !name.startsWith("move-")) continue;
          const full = join(dir, name);
          const st = fs.lstatSync(full);
          if ((st.isFile() || (st.isDirectory() && name.startsWith("move-space-"))) && st.mtimeMs < cutoffMs) {
            fs.rmSync(full, { recursive: true, force: true });
          }
        }
      } catch { /* staging dir may not exist yet */ }
    }
  }

  // lstat()-only directory measurement and non-empty check.
  function measureSpace(space) {
    const { spaceDir } = resolveSpaceDir(space, { requireWritable: false });
    let fileCount = 0, conflictCount = 0, datalessCount = 0, logicalBytes = 0, allocatedBytes = 0;
    function walk(dir) {
      for (const name of fs.readdirSync(dir)) {
        if (isIgnoredName(name)) continue;
        const full = join(dir, name);
        let st;
        try { st = fs.lstatSync(full, { bigint: true }); } catch { continue; }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          walk(full);
        } else if (st.isFile()) {
          if (isConflictName(name)) conflictCount++;
          else fileCount++;
          if (isDataless(full, st)) datalessCount++;
          logicalBytes += Number(st.size);
          allocatedBytes += Number(st.blocks) * 512;
        }
      }
    }
    walk(spaceDir);
    return { fileCount, conflictCount, datalessCount, logicalBytes, allocatedBytes };
  }

  function hasDiskContents(space) {
    let resolved;
    try { resolved = resolveSpaceDir(space, { requireWritable: false }); }
    catch { return false; }
    try {
      for (const name of fs.readdirSync(resolved.spaceDir)) {
        if (!isIgnoredName(name)) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  // Reconcile disk directory against lib_space_files (lstat-only on unchanged / dataless / binary).
  function reconcileSpace(space, { strict = false } = {}) {
    let resolved;
    try { resolved = resolveSpaceDir(space, { requireWritable: false }); }
    catch (error) { if (strict) throw error; return false; }
    const { spaceDir } = resolved;
    const seen = new Set();
    let changed = false;

    function walk(dir, prefix) {
      let names;
      try { names = fs.readdirSync(dir); } catch (error) { if (strict) throw error; return; }
      for (const rawName of names) {
        const name = rawName.normalize("NFC");
        if (isIgnoredName(name) || isConflictName(name)) continue;
        const full = join(dir, rawName);
        let st;
        try { st = fs.lstatSync(full, { bigint: true }); } catch (error) { if (strict) throw error; continue; }
        if (st.isSymbolicLink()) continue;
        const relPath = prefix ? `${prefix}/${name}` : name;
        if (seen.has(relPath)) continue;
        if (st.isDirectory()) {
          walk(full, relPath);
        } else if (st.isFile()) {
          seen.add(relPath);
          if (refreshSingleFile(space, spaceDir, relPath, { stat: st, fullPath: full })) changed = true;
        }
      }
    }
    walk(spaceDir, "");

    const timestamp = new Date(now()).toISOString();
    for (const row of sql.all`SELECT relPath, itemId FROM lib_space_files WHERE spaceId=${space.id} AND deleted=0`) {
      if (!seen.has(row.relPath)) {
        sql.run`UPDATE lib_space_files SET deleted=1, words='', updatedAt=${timestamp}, changeSeq=${bumpSeq()}
          WHERE spaceId=${space.id} AND relPath=${row.relPath}`;
        invalidateVectors(row.itemId);
        changed = true;
      }
    }
    return changed;
  }

  function readTextIfLocal(space, relPath) {
    let resolved;
    try { resolved = resolveSpaceDir(space, { requireWritable: false }); }
    catch { return null; }
    let target;
    try { target = resolveTargetPath(resolved.spaceDir, relPath, { mustExist: true }); }
    catch { return null; }
    if (!target.stat?.isFile() || isDataless(target.fullPath, target.stat)) return null;
    if (Number(target.stat.size) > MAX_TEXT_BYTES) return null;
    try {
      const { bytes, stat: opened } = readFileNoFollow(fs, target.fullPath, { maxBytes: MAX_TEXT_BYTES });
      return {
        text: bytes.toString("utf8"),
        mtimeNs: diskStamp(opened),
        size: Number(opened.size),
      };
    } catch {
      return null;
    }
  }

  // Lightweight small-text change feed (<=10 MiB per file, bounded response bytes) for Option C control-plane sync.
  function changesFeed(spacesById, { since = 0, limit = 200, includeText = false, maxTextBytes = MAX_CHANGE_FEED_TEXT_BYTES } = {}) {
    check(Number.isSafeInteger(since) && since >= 0, 400, "Invalid change cursor.");
    check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000, 400, "Invalid change feed limit.");
    const spaceIds = [...spacesById.keys()];
    if (!spaceIds.length) return { cursor: since, changes: [], hasMore: false };
    const fetched = sql.all`SELECT spaceId, relPath, itemId, revisionId, sha256, diskSize, mime, searchable, dataless, deleted, updatedAt, changeSeq
      FROM lib_space_files WHERE changeSeq > ${since} ORDER BY changeSeq ASC LIMIT ${limit + 1}`;
    let hasMore = fetched.length > limit;
    const rows = hasMore ? fetched.slice(0, limit) : fetched;
    const changes = [];
    let cursor = since;
    let totalTextBytes = 0;
    for (const row of rows) {
      const space = spacesById.get(row.spaceId);
      if (!space) {
        cursor = Math.max(cursor, row.changeSeq);
        continue;
      }
      // Emit a tombstone when a file is deleted, becomes cloud-only (dataless), or a text file grows past MAX_TEXT_BYTES.
      const oversizedText = !row.deleted && !row.dataless && isSearchableText(row.relPath, row.mime) && (row.diskSize ?? 0) > MAX_TEXT_BYTES;
      const unavailable = Boolean(row.deleted || row.dataless || oversizedText);
      if (!unavailable && row.searchable !== "text") {
        cursor = Math.max(cursor, row.changeSeq);
        continue;
      }
      const entry = {
        seq: row.changeSeq,
        spaceId: row.spaceId,
        path: row.relPath,
        itemId: row.itemId,
        revisionId: row.revisionId,
        sha256: row.sha256,
        size: row.diskSize ?? 0,
        mime: row.mime,
        deleted: unavailable,
        ...(row.dataless ? { dataless: true } : {}),
        updatedAt: row.updatedAt,
      };
      if (includeText && !unavailable) {
        const local = readTextIfLocal(space, row.relPath);
        if (!local) {
          // File disappeared, became dataless, or grew past MAX_TEXT_BYTES since reconcile: emit tombstone so consumers drop stale words/vectors.
          entry.deleted = true;
        } else {
          const byteLen = Buffer.byteLength(local.text, "utf8");
          if (changes.length > 0 && totalTextBytes + byteLen > maxTextBytes) {
            hasMore = true;
            break;
          }
          totalTextBytes += byteLen;
          entry.text = local.text;
        }
      }
      cursor = Math.max(cursor, row.changeSeq);
      changes.push(entry);
    }
    return { cursor, changes, hasMore };
  }

  // Idempotent, resumable startup migration from lib_revisions BLOBs into Space folders.
  function migrateFromSqlite(spaces, { onBeforeCommitItem, strict = false } = {}) {
    if (!roots.size) return { migrated: 0, skipped: 0, errors: [] };
    const bySpace = new Map(spaces.map(s => [s.id, s]));
    const itemRows = sql.all`SELECT DISTINCT id, spaceId FROM lib_revisions
      WHERE saveKey IS NULL AND json_extract(data, '$.fileRef') IS NULL
        AND id NOT IN (SELECT itemId FROM lib_file_migrations WHERE status='done')
      ORDER BY seq ASC`;
    if (!itemRows.length) return { migrated: 0, skipped: 0, errors: [] };

    const grouped = new Map();
    for (const row of itemRows) {
      if (!bySpace.has(row.spaceId)) continue;
      const list = grouped.get(row.spaceId) ?? [];
      list.push(row.id);
      grouped.set(row.spaceId, list);
    }

    let migrated = 0, skipped = 0;
    const errors = [];
    for (const [spaceId, itemIds] of grouped) {
      const space = bySpace.get(spaceId);
      const binding = effectiveBinding(space);
      if (!isLocalHost(binding.storageHostId) || !roots.has(binding.storageRootId)) {
        skipped += itemIds.length;
        continue;
      }
      let spaceDir, stagingDir;
      try {
        spaceDir = ensureSpaceFolder(space);
        if (!spaceDir) { skipped += itemIds.length; continue; }
        ({ stagingDir } = verifyRoot(binding.storageRootId, { requireWritable: true }));
      } catch (err) {
        if (strict) throw err;
        errors.push({ spaceId, error: err.message });
        skipped += itemIds.length;
        continue;
      }

      const taken = new Set(
        sql.all`SELECT relPath FROM lib_file_migrations WHERE spaceId=${spaceId} AND status='done'`
          .map(r => r.relPath.normalize("NFC").toLowerCase()),
      );
      const diskEntries = new Map();
      for (const name of fs.readdirSync(spaceDir)) {
        if (isIgnoredName(name)) continue;
        diskEntries.set(name.normalize("NFC").toLowerCase(), name);
      }

      const diskFileMatchesSha = (diskName, expectedSha) => {
        const full = join(spaceDir, diskName);
        let st;
        try { st = fs.lstatSync(full, { bigint: true }); } catch { return false; }
        if (!st.isFile() || st.isSymbolicLink() || isDataless(full, st)) return false;
        try { return sha256FileSync(fs, full) === expectedSha; } catch { return false; }
      };

      for (const itemId of itemIds) {
        try {
          const revisions = sql.all`SELECT seq, revisionId, data, bytes FROM lib_revisions WHERE id=${itemId} ORDER BY seq ASC`;
          if (!revisions.length) continue;
          const latestRow = revisions[revisions.length - 1];
          const latestData = JSON.parse(latestRow.data);
          if (latestData.fileRef || latestData.statement) { skipped++; continue; }
          // A restore can lack a version's content. An empty file must not take its place.
          if (revisions.some(row => row.bytes === null && JSON.parse(row.data).sha256)) { skipped++; continue; }

          const latestBytes = latestData.kind === "note"
            ? Buffer.from(latestData.text ?? "", "utf8")
            : (latestRow.bytes ? Buffer.from(latestRow.bytes) : Buffer.alloc(0));
          const expectedSha = sha256Buffer(latestBytes);
          const rawCandidate = sanitizeFileName(latestData.name, { appendMd: latestData.kind === "note" });
          const ext = extname(rawCandidate);
          const stem = ext ? rawCandidate.slice(0, -ext.length) : rawCandidate;

          let finalRelPath = rawCandidate;
          let reuseExisting = false;
          const candidateKey = rawCandidate.normalize("NFC").toLowerCase();

          // Resolve collisions (and check disambiguated candidates for SHA-256 match on resume!).
          const pickCandidate = (prefixStem) => {
            let attempt = prefixStem;
            let n = 2;
            for (;;) {
              const name = `${attempt}${ext}`;
              const key = name.normalize("NFC").toLowerCase();
              if (!taken.has(key)) {
                if (!diskEntries.has(key)) return { relPath: name, reuse: false };
                const existingDisk = diskEntries.get(key);
                if (diskFileMatchesSha(existingDisk, expectedSha)) {
                  return { relPath: existingDisk.normalize("NFC"), reuse: true };
                }
              }
              attempt = `${prefixStem}-${n++}`;
            }
          };

          if (!taken.has(candidateKey) && diskEntries.has(candidateKey)) {
            const existingDisk = diskEntries.get(candidateKey);
            if (diskFileMatchesSha(existingDisk, expectedSha)) {
              finalRelPath = existingDisk.normalize("NFC");
              reuseExisting = true;
            } else {
              const picked = pickCandidate(`${stem}-migrated-${itemId.slice(0, 8)}`);
              finalRelPath = picked.relPath;
              reuseExisting = picked.reuse;
            }
          } else if (taken.has(candidateKey)) {
            const picked = pickCandidate(`${stem}-${itemId.slice(0, 8)}`);
            finalRelPath = picked.relPath;
            reuseExisting = picked.reuse;
          }

          const finalKey = finalRelPath.normalize("NFC").toLowerCase();
          taken.add(finalKey);
          diskEntries.set(finalKey, finalRelPath);

          // 1. Preserve ALL historical revisions (never pruned during migration).
          const mime = latestData.kind === "note" ? mimeForPath(finalRelPath) : (latestData.mime || mimeForPath(finalRelPath));
          for (const rev of revisions) {
            const d = JSON.parse(rev.data);
            const revBytes = d.kind === "note"
              ? Buffer.from(d.text ?? "", "utf8")
              : (rev.bytes ? Buffer.from(rev.bytes) : null);
            if (!revBytes) continue;
            const revMime = d.kind === "note" ? mimeForPath(finalRelPath) : (d.mime || mime);
            if (isTextMime(revMime) && revBytes.length <= MAX_TEXT_BYTES) {
              recordUndo(spaceId, finalRelPath, itemId, rev.revisionId, revBytes, revMime, {
                createdAt: d.createdAt,
                preserved: true,
              });
            } else if (rev.seq !== latestRow.seq) {
              recordArchiveBlob(spaceId, finalRelPath, itemId, rev.revisionId, revBytes, revMime, d.createdAt);
            }
          }

          // 2. Export latest bytes atomically without overwriting differing files, then verify SHA-256 parity.
          const { fullPath: targetPath } = resolveTargetPath(spaceDir, finalRelPath, { mustExist: false });
          if (!reuseExisting) {
            const tempPath = writeTempBytes(stagingDir, latestBytes);
            try {
              placeStagedFileAtomic(tempPath, targetPath, { exclusive: true });
            } catch (err) {
              fs.rmSync(tempPath, { force: true });
              throw err;
            }
          }
          const verifiedSha = sha256FileSync(fs, targetPath);
          check(verifiedSha === expectedSha, 500, `Migration SHA-256 mismatch for ${finalRelPath}.`);

          onBeforeCommitItem?.({ spaceId, itemId, relPath: finalRelPath, sha256: verifiedSha });

          const committedStat = fs.lstatSync(targetPath, { bigint: true });
          const textEligible = isSearchableText(finalRelPath, mime) && Number(committedStat.size) <= MAX_TEXT_BYTES;
          const words = textEligible ? fold(`${finalRelPath}\n${latestBytes.toString("utf8")}`) : fold(finalRelPath);
          const timestamp = latestData.createdAt ?? new Date(now()).toISOString();

          db.exec("SAVEPOINT migrate_item");
          try {
            sql.run`INSERT INTO lib_space_files(spaceId, relPath, itemId, revisionId, diskMtimeNs, diskSize, sha256, mime, kind, searchable, dataless, words, updatedAt, deleted, changeSeq)
              VALUES (${spaceId}, ${finalRelPath}, ${itemId}, ${latestRow.revisionId}, ${diskStamp(committedStat)}, ${Number(committedStat.size)}, ${verifiedSha}, ${mime}, ${latestData.kind}, ${textEligible ? "text" : "name"}, 0, ${words}, ${timestamp}, 0, ${bumpSeq()})
              ON CONFLICT(spaceId, relPath) DO UPDATE SET itemId=excluded.itemId, revisionId=excluded.revisionId,
                diskMtimeNs=excluded.diskMtimeNs, diskSize=excluded.diskSize, sha256=excluded.sha256, mime=excluded.mime,
                kind=excluded.kind, searchable=excluded.searchable, dataless=0, words=excluded.words, updatedAt=excluded.updatedAt,
                deleted=0, changeSeq=excluded.changeSeq`;
            for (const rev of revisions) {
              const d = JSON.parse(rev.data);
              delete d.text;
              d.migratedRelPath = finalRelPath;
              sql.run`UPDATE lib_revisions SET bytes=NULL, data=${JSON.stringify(d)} WHERE seq=${rev.seq}`;
            }
            invalidateVectors(itemId);
            sql.run`INSERT INTO lib_file_migrations(itemId, spaceId, relPath, latestRevisionId, sha256, status, updatedAt)
              VALUES (${itemId}, ${spaceId}, ${finalRelPath}, ${latestRow.revisionId}, ${verifiedSha}, 'done', ${new Date(now()).toISOString()})
              ON CONFLICT(itemId) DO UPDATE SET relPath=excluded.relPath, latestRevisionId=excluded.latestRevisionId,
                sha256=excluded.sha256, status='done', updatedAt=excluded.updatedAt`;
            db.exec("RELEASE migrate_item");
          } catch (err) {
            db.exec("ROLLBACK TO migrate_item; RELEASE migrate_item");
            throw err;
          }
          migrated++;
        } catch (err) {
          if (strict) throw err;
          errors.push({ spaceId, itemId, error: err.message });
          skipped++;
        }
      }
    }
    return { migrated, skipped, errors };
  }

  // Directory watchers (fs.watch + debounced lstat reconcile).
  const watchers = new Map();
  const timers = new Map();
  let closed = false;

  function watchSpace(space) {
    if (closed || watchers.has(space.id)) return;
    let resolved;
    try { resolved = resolveSpaceDir(space, { requireWritable: false }); }
    catch { return; }
    try {
      const watcher = fs.watch(resolved.spaceDir, { recursive: true }, () => {
        if (closed) return;
        clearTimeout(timers.get(space.id));
        const timer = setTimeout(() => {
          timers.delete(space.id);
          if (closed) return;
          const fresh = sql.get`SELECT * FROM lib_spaces WHERE id=${space.id}`;
          if (fresh && reconcileSpace(fresh)) onChange();
        }, 150);
        timer.unref?.();
        timers.set(space.id, timer);
      });
      watcher.unref?.();
      watcher.on("error", () => {
        watchers.delete(space.id);
        try { watcher.close(); } catch { /* ignore */ }
      });
      watchers.set(space.id, watcher);
    } catch {
      // Fall back to on-demand lstat reconcile if platform/fs doesn't support recursive watch.
    }
  }

  function startWatching(spaces) {
    cleanupStaleStaging();
    pruneAllUndo();
    for (const space of spaces) watchSpace(space);
  }

  function close() {
    closed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const watcher of watchers.values()) {
      try { watcher.close(); } catch { /* ignore */ }
    }
    watchers.clear();
  }

  function listApprovedRoots() {
    return [...roots.values()].map(({ id, label, path, readOnly, builtIn }) => ({
      id, label, path, readOnly, builtIn,
    }));
  }

  function diskFolderNamesInRoot(rootId) {
    const names = new Set();
    try {
      const verified = verifyRoot(rootId, { requireWritable: false });
      for (const name of fs.readdirSync(verified.realPath)) {
        if (!isIgnoredName(name)) names.add(name.normalize("NFC").toLowerCase());
      }
    } catch { /* root may not be initialized yet */ }
    return names;
  }

  const links = createFileLinks(db, { stat, openRange, rootCapacity, effectiveBinding, freePath, startUpload, uploadStatus,
    appendUploadChunk, commitUpload, abortUpload }, { now, onChange });

  // Match by location, never by content alone. Two documents may have identical bytes.
  const pathHash = (space, path) => sha256Buffer(JSON.stringify([effectiveBinding(space).storageRootId, space.folderName, path]));

  const cloudHashes = new Map();
  async function spaceIndex(parent, forCloud = false) {
    const files = [], scanned = new Set(), unavailable = new Set();
    for (const space of sql.all`SELECT * FROM lib_spaces WHERE folderName IS NOT NULL`) {
      const binding = effectiveBinding(space);
      if (!isLocalHost(binding.storageHostId)) continue;
      const root = roots.get(binding.storageRootId);
      if (root && !isSameOrInside(root.path, parent)) continue;
      let spaceDir;
      try {
        ({ spaceDir } = resolveSpaceDir(space));
        reconcileSpace(space, { strict: true });
      } catch (error) {
        if (error.status !== 404 && error.status !== 503 && error.code !== "ENOENT") throw error;
        unavailable.add(space.id);
        continue;
      }
      scanned.add(space.id);
      for (const row of sql.all`SELECT relPath,itemId,revisionId,sha256,diskMtimeNs,diskSize,dataless FROM lib_space_files
          WHERE spaceId=${space.id} AND deleted=0`) {
        const { relPath, itemId, revisionId } = row;
        // Ordinary scans leave large and binary files unopened.
        let { sha256 } = row;
        if (!row.dataless && !sha256) {
          const { fullPath } = resolveTargetPath(spaceDir, relPath, { mustExist: true });
          sha256 = await sha256File(fs, fullPath);
          check(diskStamp(fs.lstatSync(fullPath, { bigint: true })) === row.diskMtimeNs, 409, "Space file changed during backup.");
          sql.run`UPDATE lib_space_files SET sha256=${sha256} WHERE spaceId=${space.id} AND relPath=${relPath}
            AND diskMtimeNs=${row.diskMtimeNs} AND revisionId=${revisionId}`;
        }
        const path = join(spaceDir, relPath).slice(parent.length + 1).normalize("NFC");
        if (!row.dataless && forCloud && !cloudHashes.has(sha256)) {
          const { fullPath } = resolveTargetPath(spaceDir, relPath, { mustExist: true });
          const xor = quickXor();
          for await (const bytes of fs.createReadStream(fullPath, { fd: openNoFollow(fs, fullPath), autoClose: true })) xor.update(bytes);
          check(diskStamp(fs.lstatSync(fullPath, { bigint: true })) === row.diskMtimeNs, 409, "Space file changed during backup.");
          cloudHashes.set(sha256, xor.digest());
        }
        files.push({ spaceId: space.id, pathHash: pathHash(space, relPath), syncHash: sha256Buffer(path),
          treeHash: sha256Buffer(path.split("/", 1)[0]), itemId, revisionId, sha256,
          ...(row.dataless ? { dataless: true } : forCloud && { cloud: [path, row.diskSize, cloudHashes.get(sha256)] }) });
      }
    }
    return { files, scanned, unavailable };
  }

  function pendingRestore(spaceId) {
    return sql.get`SELECT rootId,point FROM lib_space_restore WHERE spaceId=${spaceId}`;
  }

  function finishRestore(spaceId) {
    sql.run`DELETE FROM lib_space_restore WHERE spaceId=${spaceId}`;
  }

  // Many Spaces can share one large manifest. Parse it once during registration.
  let recovery;
  function restoreSpace(space, { rootId, point }) {
    const { realPath } = verifyApprovedRoot(backupRoots.get(rootId));
    const folder = join(realPath, "points");
    const match = /^\d{8}T\d{6}Z-([a-f0-9]{16})\.json$/.exec(point);
    check(match && fs.lstatSync(folder).isDirectory(), 400, "Invalid recovery point.");
    const path = join(folder, point);
    if (recovery?.path !== path) {
      const { bytes } = readFileNoFollow(fs, path);
      check(sha256Buffer(bytes).startsWith(match[1]), 409, "Damaged recovery point.");
      recovery = { path, spaces: Map.groupBy(JSON.parse(bytes).spaceFiles, row => row.spaceId) };
    }
    const { spaceDir } = resolveSpaceDir(space);
    reconcileSpace(space);
    // A retry must not roll back a recovered revision or assign a moved item's ID a second time.
    const known = new Set(sql.all`SELECT itemId FROM lib_space_files WHERE spaceId=${space.id}`.map(row => row.itemId));
    const saved = new Map((recovery.spaces.get(space.id) ?? []).filter(row => !known.has(row.itemId)).map(row => [row.pathHash, row]));
    for (const row of sql.all`SELECT relPath,sha256 FROM lib_space_files WHERE spaceId=${space.id} AND deleted=0 AND dataless=0`) {
      const old = saved.get(pathHash(space, row.relPath));
      if (!old) continue;
      saved.delete(old.pathHash);
      const sha = row.sha256 ?? sha256FileSync(fs, resolveTargetPath(spaceDir, row.relPath, { mustExist: true }).fullPath);
      sql.run`UPDATE lib_space_files SET itemId=${old.itemId}, sha256=${sha},
        revisionId=CASE WHEN ${sha}=${old.sha256} THEN ${old.revisionId} ELSE revisionId END
        WHERE spaceId=${space.id} AND relPath=${row.relPath}`;
    }
    return saved.size;
  }

  const points = createBackupPoints(db, { backupRoots, libraryRoots, verify: verifyApprovedRoot, lock: withUploadLock, fs, spaceIndex });
  const library = createLibraryFiles(db, { roots: libraryRoots, verify: verifyApprovedRoot, lock: withUploadLock, sha256File, fs, now, points });

  return {
    enabled: roots.size > 0 || backupRoots.size > 0 || libraryRoots.size > 0,
    links,
    library,
    hasBackupRoot: id => backupRoots.has(id),
    writeBackup,
    backupFiles,
    pruneBackup,
    points, pendingRestore, finishRestore, restoreSpace,
    roots: listApprovedRoots,
    hasRoot: rootId => roots.has(rootId),
    hasHostRoot,
    isLocalHost,
    isRemoteHostKnown,
    getRemoteCursor,
    applyRemoteChanges,
    readTextForEmbedding,
    getDefaultBinding,
    setDefaultBinding,
    moveSpaceToBinding,
    rootCapacity,
    spaceStorageSummary,
    storageStatusSnapshot,
    effectiveBinding,
    verifyRoot,
    resolveSpaceDir,
    ensureSpaceFolder,
    diskFolderNamesInRoot,
    list,
    stat,
    statForHttp,
    localFile,
    read,
    readTextIfLocal,
    write,
    writeSync,
    mkdir,
    move,
    moveAcrossSpaces,
    remove,
    trash,
    deletePreview,
    deletePermanently,
    deletionStatus,
    listDeletedTexts,
    countRetainedVersions,
    spaceStats,
    computerInfo,
    listUndo,
    readUndo,
    readUndoByRevision,
    readArchiveBlob,
    restoreUndo,
    restoreUndoSync,
    cleanupSpaceBlobs,
    openRange,
    startUpload,
    uploadStatus,
    appendUploadChunk,
    commitUpload,
    abortUpload,
    measureSpace,
    hasDiskContents,
    reconcileSpace,
    changesFeed,
    migrateFromSqlite,
    watchSpace,
    startWatching,
    close,
  };
}

function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function decodeRouteSegment(raw, label) {
  try { return decodeURIComponent(raw); }
  catch { throw fail(400, `Invalid encoded ${label}.`); }
}

async function readSmallJson(request, signal, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    signal?.throwIfAborted();
    size += chunk.length;
    if (size > limit) throw fail(413, "Request payload too large.");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { throw fail(400, "Invalid JSON payload."); }
  check(parsed && typeof parsed === "object" && !Array.isArray(parsed), 400, "JSON object payload is required.");
  return parsed;
}

// Handles streaming /files/:spaceId/content/*path and /files/:spaceId/uploads... requests.
export async function handleFilesHttpRequest(request, response, {
  spaceFiles,
  getSpace,
  changed = () => {},
  signal,
  revoked = () => false,
}) {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const match = /^\/files\/([^/]+)\/(content|uploads)(?:\/(.*))?$/.exec(url.pathname);
  if (!match) throw fail(404, "Unknown files route.");
  const spaceId = decodeRouteSegment(match[1], "Space ID");
  const section = match[2];
  const rest = match[3] ?? "";
  const space = getSpace(spaceId);
  check(space, 404, "Space not found.");

  const sendJson = (status, body) => {
    if (revoked() || response.writableEnded) return;
    response.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(JSON.stringify(body));
  };

  if (section === "content") {
    check(request.method === "GET" || request.method === "HEAD", 405, "Method not allowed.");
    const relPath = rest.split("/").map(seg => decodeRouteSegment(seg, "path")).join("/");
    if (request.method === "HEAD") {
      const info = spaceFiles.statForHttp(space, relPath);
      if (revoked()) return;
      response.writeHead(200, {
        "Content-Type": info.mime,
        "Content-Length": String(info.size),
        "Accept-Ranges": "bytes",
        "ETag": `"${info.revisionId}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": contentDisposition(info.name),
      });
      response.end();
      return;
    }
    let result;
    try {
      result = spaceFiles.openRange(space, relPath, {
        rangeHeader: request.headers.range,
        allowHydrate: true,
      });
    } catch (err) {
      if (err?.status === 416) {
        if (revoked() || response.writableEnded) return;
        response.writeHead(416, {
          "Content-Type": "application/json",
          "Content-Range": err.contentRange ?? "bytes */*",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        response.end(JSON.stringify({ error: err.message }));
        return;
      }
      throw err;
    }
    const onAbort = () => result.stream.destroy();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (revoked()) { result.stream.destroy(); return; }
      const headers = {
        "Content-Type": result.mime,
        "Content-Length": String(result.length),
        "Accept-Ranges": "bytes",
        "ETag": `"${result.revisionId}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": contentDisposition(result.name),
      };
      if (result.contentRange) headers["Content-Range"] = result.contentRange;
      response.writeHead(result.status, headers);
      await pipeline(result.stream, response);
    } catch (err) {
      if (signal?.aborted || revoked()) return;
      throw err;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    return;
  }

  // Resumable uploads: POST /uploads, GET|PATCH|DELETE /uploads/:id, POST /uploads/:id/commit
  if (!rest) {
    check(request.method === "POST", 405, "Method not allowed.");
    const body = await readSmallJson(request, signal);
    const started = spaceFiles.startUpload(space, body);
    sendJson(201, started);
    return;
  }
  const parts = rest.split("/");
  const uploadId = decodeRouteSegment(parts[0], "upload ID");
  if (parts.length === 1) {
    if (request.method === "GET") {
      sendJson(200, spaceFiles.uploadStatus(space, uploadId));
      return;
    }
    if (request.method === "PATCH") {
      const rawOffset = request.headers["upload-offset"];
      check(typeof rawOffset === "string" && /^\d+$/.test(rawOffset), 400, "Valid Upload-Offset header is required.");
      const offset = Number(rawOffset);
      const updated = await spaceFiles.appendUploadChunk(space, uploadId, offset, request, { signal });
      sendJson(200, updated);
      return;
    }
    if (request.method === "DELETE") {
      sendJson(200, await spaceFiles.abortUpload(space, uploadId));
      return;
    }
    throw fail(405, "Method not allowed.");
  }
  if (parts.length === 2 && parts[1] === "commit") {
    check(request.method === "POST", 405, "Method not allowed.");
    const body = await readSmallJson(request, signal);
    const committed = await spaceFiles.commitUpload(space, uploadId, body);
    changed();
    sendJson(200, committed);
    return;
  }
  throw fail(404, "Unknown upload route.");
}

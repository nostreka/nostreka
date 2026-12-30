// SPDX-License-Identifier: MPL-2.0
// Builds and verifies a web UI overlay bundle from a local Nostreka worktree
// without modifying the unpacked release package.
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

export const OVERLAY_MANIFEST_VERSION = 1;
export const OVERLAY_MANIFEST_KIND = "nostreka-web-overlay";
export const OVERLAY_MANIFEST_FILE = "overlay-manifest.json";

// web/main.mjs skips these desktop-only files from client/view/.
const DESKTOP_ONLY_VIEW_FILES = new Set([
  "client/view/index.html",
  "client/view/bridge.js",
  "client/view/file.html",
  "client/view/file.js",
  "client/view/file.css",
]);

const STATIC_VIEW_FILES = ["preview.html", "integration.js", "ui.js"];
const ALLOWED_WEB_PAGE_EXTS = new Set([".html", ".js", ".css", ".svg", ".woff2"]);

const PRIVATE_EXTENSIONS = new Set([
  ".pem", ".key", ".p12", ".pfx", ".kdbx", ".crt", ".cer", ".der",
  ".jks", ".keystore", ".env", ".bak", ".orig", ".swp", ".swo", ".tmp", ".log",
]);

const PRIVATE_NAME_PATTERN =
  /(^|[._-])(secret|secrets|token|tokens|key|keys|local|credential|credentials|password|passwords|private|id_rsa|id_ed25519|id_ecdsa|netrc)([._-]|$)/i;

// Directories where every matching file is part of inputs.sha256 (outside the web UI layer).
// browser/ has non-runtime release helpers alongside the six files pinned in inputs.sha256,
// so browser runtime files are checked directly via inputs.sha256.
const UNSUPPORTED_RUNTIME_SCANS = [
  { dir: "host/src", recursive: true, ext: ".rs" },
  { dir: "host/macos", recursive: true, ext: null },
  { dir: "tet", recursive: false, ext: ".mjs" },
  { dir: "shared", recursive: false, ext: ".mjs" },
  { dir: "storage", recursive: false, ext: ".mjs" },
  { dir: "connect", recursive: false, ext: ".mjs" },
  { dir: "web", recursive: false, ext: ".mjs" },
  { dir: "client", recursive: false, ext: ".mjs" },
  { dir: "client/t3", recursive: false, ext: ".mjs" },
  { dir: "defaults", recursive: true, ext: null },
];

export class OverlayError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "OverlayError";
    this.code = code;
    Object.assign(this, details);
  }
}

function toPosix(p) {
  return p.split(sep).join("/");
}

function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256File(filePath) {
  return sha256Bytes(readFileSync(filePath));
}

function compress(bytes) {
  return {
    gzip: gzipSync(bytes),
    br: brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }),
  };
}

export function isPrivatePath(relPosix) {
  const segments = relPosix.split("/").filter(Boolean);
  for (const segment of segments) {
    if (segment.startsWith(".")) return true;
    const ext = extname(segment).toLowerCase();
    if (PRIVATE_EXTENSIONS.has(ext)) return true;
    if (PRIVATE_NAME_PATTERN.test(segment)) return true;
  }
  return false;
}

export function isSupportedOverlayFile(relPosix) {
  if (relPosix.startsWith("client/view/")) {
    return !DESKTOP_ONLY_VIEW_FILES.has(relPosix);
  }
  if (relPosix.startsWith("client/t3/")) {
    // client/t3/*.mjs are runtime Node modules used by client/notices.mjs and client/transcript.mjs.
    return !relPosix.endsWith(".mjs");
  }
  if (relPosix === "client/browser-page.mjs" || relPosix === "client/link-page.mjs") {
    return true;
  }
  if (relPosix.startsWith("web/page/")) {
    return true;
  }
  if (
    relPosix === "overlay/src/zen/images/tet-small.svg" ||
    relPosix === "overlay/nostreka/nostreka.svg" ||
    relPosix === "overlay/src/zen/urlbar/NostrekaTetAvatar.sys.mjs" ||
    relPosix === "overlay/src/zen/tabs/nostreka-tet.css"
  ) {
    return true;
  }
  return false;
}

function ensureInsideRoot(rootReal, targetPath) {
  const real = realpathSync(targetPath);
  if (real !== rootReal && !real.startsWith(rootReal + sep)) {
    throw new OverlayError(
      "path_escape",
      `Refusing path outside overlay root: ${targetPath}`,
      { path: targetPath },
    );
  }
  return real;
}

function isRegularFileInside(rootReal, targetPath) {
  try {
    lstatSync(targetPath);
  } catch {
    return null;
  }
  const real = ensureInsideRoot(rootReal, targetPath);
  const stat = statSync(real);
  return stat.isFile() ? real : null;
}

function resolveSafeStaticFile(sourceReal, targetPath, { allowedExts = null } = {}) {
  const real = isRegularFileInside(sourceReal, targetPath);
  if (!real) return null;
  const rel = toPosix(relative(sourceReal, real));
  if (isPrivatePath(rel)) {
    throw new OverlayError(
      "private_file_included",
      "Refusing to include a private file in the web UI overlay bundle.",
    );
  }
  if (allowedExts && !allowedExts.has(extname(rel).toLowerCase())) {
    throw new OverlayError(
      "disallowed_asset_type",
      "Refusing to include a disallowed file type in the web UI overlay bundle.",
    );
  }
  return real;
}

export function parseInputsSha256(filePath, raw = readFileSync(filePath, "utf8")) {
  const entries = new Map();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#")) continue;
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!match) {
      throw new OverlayError("invalid_package", `Malformed line in inputs.sha256: ${line}`);
    }
    entries.set(match[2], match[1]);
  }
  if (!entries.size) {
    throw new OverlayError("invalid_package", `No entries found in ${filePath}`);
  }
  return entries;
}

function walkRegularFiles(baseDir, rootReal, { recursive, ext, allowedExts = null, skipPrivate = true }) {
  const found = [];
  if (!existsSync(baseDir)) return found;
  const visit = dir => {
    try {
      ensureInsideRoot(rootReal, dir);
    } catch {
      return;
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "target") continue;
      const full = join(dir, entry.name);
      const rel = toPosix(relative(rootReal, full));
      if (skipPrivate && isPrivatePath(rel)) continue;
      if (entry.isDirectory()) {
        if (recursive) visit(full);
        continue;
      }
      if (entry.isSymbolicLink()) {
        let real;
        try {
          real = ensureInsideRoot(rootReal, full);
        } catch {
          continue;
        }
        const targetRel = toPosix(relative(rootReal, real));
        if (skipPrivate && isPrivatePath(targetRel)) continue;
        const st = statSync(real);
        if (st.isDirectory()) {
          if (recursive) visit(real);
        } else if (
          st.isFile() &&
          (!ext || entry.name.endsWith(ext)) &&
          (!allowedExts || (allowedExts.has(extname(entry.name).toLowerCase()) && allowedExts.has(extname(targetRel).toLowerCase())))
        ) {
          found.push(rel);
        }
        continue;
      }
      if (
        entry.isFile() &&
        (!ext || entry.name.endsWith(ext)) &&
        (!allowedExts || allowedExts.has(extname(entry.name).toLowerCase()))
      ) {
        found.push(rel);
      }
    }
  };
  visit(baseDir);
  return found.sort();
}

/**
 * Compares the local worktree against the unpacked release's inputs.sha256.
 * Rejects any change outside the supported web UI layer so callers know a full build is required.
 */
export function inspectWorktreeChanges(sourceReal, rootReal) {
  const inputsPath = join(rootReal, "inputs.sha256");
  if (!existsSync(inputsPath)) {
    throw new OverlayError(
      "invalid_package",
      `Unpacked package is missing inputs.sha256 (${inputsPath}); cannot verify overlay layer boundaries.`,
    );
  }
  const inputs = readFileSync(inputsPath);
  const releaseInputs = parseInputsSha256(inputsPath, inputs.toString("utf8"));
  const inputsDigest = sha256Bytes(inputs);
  const unsupportedChanges = [];
  const changedWebFiles = [];

  for (const [relPath, expectedSha] of releaseInputs) {
    const full = join(sourceReal, relPath);
    const supported = isSupportedOverlayFile(relPath);
    let actualPath = null;
    try {
      actualPath = isRegularFileInside(sourceReal, full);
    } catch (error) {
      if (!supported) {
        unsupportedChanges.push(relPath);
        continue;
      }
      throw error;
    }
    if (!actualPath) {
      if (supported) changedWebFiles.push(relPath);
      else unsupportedChanges.push(relPath);
      continue;
    }
    const actualSha = sha256File(actualPath);
    if (actualSha !== expectedSha) {
      if (supported) changedWebFiles.push(relPath);
      else unsupportedChanges.push(relPath);
    }
  }

  // Detect newly added files in unsupported runtime directories.
  for (const scan of UNSUPPORTED_RUNTIME_SCANS) {
    const dirPath = join(sourceReal, scan.dir);
    for (const rel of walkRegularFiles(dirPath, sourceReal, {
      recursive: scan.recursive,
      ext: scan.ext,
      skipPrivate: true,
    })) {
      if (isSupportedOverlayFile(rel)) continue;
      if (!releaseInputs.has(rel)) {
        unsupportedChanges.push(rel);
      }
    }
  }

  // Detect newly added supported web UI files.
  for (const [dir, recursive] of [["client/view", true], ["client/t3", false], ["web/page", false]]) {
    for (const rel of walkRegularFiles(join(sourceReal, dir), sourceReal, {
      recursive,
      ext: null,
      allowedExts: dir === "web/page" ? ALLOWED_WEB_PAGE_EXTS : null,
      skipPrivate: true,
    })) {
      if (!isSupportedOverlayFile(rel)) continue;
      if (!releaseInputs.has(rel)) {
        changedWebFiles.push(rel);
      }
    }
  }

  const uniqueUnsupported = [...new Set(unsupportedChanges)].sort();
  if (uniqueUnsupported.length > 0) {
    const preview = uniqueUnsupported.slice(0, 10).join(", ");
    const more = uniqueUnsupported.length > 10 ? ` (+${uniqueUnsupported.length - 10} more)` : "";
    throw new OverlayError(
      "full_build_required",
      `Overlay requires a full build: changes outside the supported web UI layer cannot be applied with --overlay (${preview}${more}). Build a full test package with "node kottos/package.mjs build" instead.`,
      { files: uniqueUnsupported },
    );
  }

  return {
    inputsDigest,
    releaseInputPaths: new Set(releaseInputs.keys()),
    changedWebFiles: [...new Set(changedWebFiles)].sort(),
  };
}

export function hashBundleFiles(bundleDir) {
  const files = {};
  const bundleReal = realpathSync(bundleDir);
  const rels = [];

  for (const sub of ["client/view", "web/page"]) {
    const base = join(bundleReal, sub);
    if (!existsSync(base)) {
      throw new OverlayError("invalid_bundle", `Overlay bundle is missing ${sub}/`);
    }
    const visit = dir => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          throw new OverlayError("invalid_bundle", `Unexpected symlink in overlay bundle: ${full}`);
        }
        if (entry.isDirectory()) {
          visit(full);
        } else if (entry.isFile()) {
          rels.push(toPosix(relative(bundleReal, full)));
        }
      }
    };
    visit(base);
  }

  rels.sort();
  const hash = createHash("sha256");
  for (const rel of rels) {
    const bytes = readFileSync(join(bundleReal, rel));
    const fileSha = sha256Bytes(bytes);
    files[rel] = { sha256: fileSha, size: bytes.length };
    hash.update(`${rel}\0${bytes.length}\0${fileSha}\n`);
  }
  return { sha256: hash.digest("hex"), files };
}

export function isPrebuiltOverlayBundle(dirPath) {
  return existsSync(join(dirPath, OVERLAY_MANIFEST_FILE));
}

export function verifyOverlayBundle(bundleDir, rootDir) {
  const bundleReal = realpathSync(bundleDir);
  const manifestPath = join(bundleReal, OVERLAY_MANIFEST_FILE);
  if (!existsSync(manifestPath)) {
    throw new OverlayError("invalid_bundle", `Missing ${OVERLAY_MANIFEST_FILE} in ${bundleReal}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new OverlayError("invalid_bundle", `Invalid ${OVERLAY_MANIFEST_FILE}: ${error.message}`);
  }
  if (manifest?.version !== OVERLAY_MANIFEST_VERSION || manifest?.kind !== OVERLAY_MANIFEST_KIND) {
    throw new OverlayError("invalid_bundle", `Unsupported overlay manifest in ${bundleReal}`);
  }
  if (typeof manifest.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.sha256)) {
    throw new OverlayError("invalid_bundle", `Invalid bundle sha256 in ${manifestPath}`);
  }

  if (rootDir) {
    const inputsPath = join(realpathSync(rootDir), "inputs.sha256");
    if (manifest.base_inputs_sha256 && existsSync(inputsPath)) {
      const actualInputsSha = sha256File(inputsPath);
      if (actualInputsSha !== manifest.base_inputs_sha256) {
        throw new OverlayError(
          "release_mismatch",
          "Overlay bundle was built against a different Nostreka AI release package.",
        );
      }
    }
  }

  const { sha256, files } = hashBundleFiles(bundleReal);
  const recordedKeys = Object.keys(manifest.files ?? {}).sort();
  const actualKeys = Object.keys(files).sort();
  if (
    sha256 !== manifest.sha256 ||
    recordedKeys.length !== actualKeys.length ||
    recordedKeys.some((key, i) => key !== actualKeys[i] || manifest.files[key]?.sha256 !== files[key]?.sha256)
  ) {
    throw new OverlayError(
      "invalid_bundle",
      `Overlay bundle digest mismatch: expected ${manifest.sha256}, got ${sha256}`,
    );
  }

  return {
    ...manifest,
    bundle: bundleReal,
  };
}

function readReleaseMetadata(rootReal) {
  const releasePath = join(rootReal, "release.json");
  if (!existsSync(releasePath)) return { build: null, commit: null };
  try {
    const data = JSON.parse(readFileSync(releasePath, "utf8")) ?? {};
    return { build: data.build ?? null, commit: data.commit ?? null };
  } catch {
    return { build: null, commit: null };
  }
}

async function loadEsbuild(sourceReal) {
  const esbuildEntry = join(sourceReal, "client/node_modules/esbuild/lib/main.js");
  if (!existsSync(esbuildEntry)) {
    throw new OverlayError(
      "missing_dependencies",
      `Missing client/node_modules in ${sourceReal}. Run "npm ci --prefix client --ignore-scripts --include=optional" in the worktree first.`,
    );
  }
  return import(pathToFileURL(esbuildEntry).href);
}

function assertCleanMetafileInputs(metafile, sourceReal, clientDir, releaseInputPaths) {
  const nodeModulesPath = join(clientDir, "node_modules");
  const nodeModulesReal = existsSync(nodeModulesPath) ? realpathSync(nodeModulesPath) : null;
  const sourceInputs = [];
  for (const input of Object.keys(metafile?.inputs ?? {})) {
    const abs = resolve(clientDir, input);
    const relFromAbs = toPosix(relative(sourceReal, abs));
    if (relFromAbs.startsWith("client/node_modules/")) continue;
    const real = realpathSync(abs);
    if (nodeModulesReal && (real === nodeModulesReal || real.startsWith(nodeModulesReal + sep))) continue;
    if (real !== sourceReal && !real.startsWith(sourceReal + sep)) {
      throw new OverlayError("path_escape", `Refusing path outside overlay root: ${abs}`, { path: abs });
    }
    const rel = toPosix(relative(sourceReal, real));
    if (rel.startsWith("client/node_modules/")) continue;
    if (!releaseInputPaths.has(rel) && isPrivatePath(rel)) {
      throw new OverlayError(
        "private_file_included",
        "Refusing to include a private file in the web UI overlay bundle.",
      );
    }
    sourceInputs.push(rel);
  }
  return sourceInputs;
}

const BUNDLE_TOP_LEVEL_ENTRIES = new Set([OVERLAY_MANIFEST_FILE, "client", "web"]);

function isSafeReplaceableOutputDir(targetDir) {
  const entries = readdirSync(targetDir);
  if (entries.length === 0) return true;
  if (!entries.includes(OVERLAY_MANIFEST_FILE)) return false;
  if (entries.some(name => !BUNDLE_TOP_LEVEL_ENTRIES.has(name))) return false;
  try {
    const manifest = JSON.parse(readFileSync(join(targetDir, OVERLAY_MANIFEST_FILE), "utf8"));
    return manifest?.version === OVERLAY_MANIFEST_VERSION && manifest?.kind === OVERLAY_MANIFEST_KIND;
  } catch {
    return false;
  }
}

function assertSafeOutputTarget(outPath, sourceReal, rootReal) {
  if (
    outPath === sourceReal ||
    sourceReal.startsWith(outPath + sep) ||
    outPath === rootReal ||
    rootReal.startsWith(outPath + sep)
  ) {
    throw new OverlayError(
      "invalid_output",
      `Refusing to write overlay bundle into source or release directory: ${outPath}`,
    );
  }
  if (!existsSync(outPath)) return;
  let stat;
  try {
    stat = lstatSync(outPath);
  } catch (error) {
    throw new OverlayError("invalid_output", `Cannot inspect output path ${outPath}: ${error.message}`);
  }
  if (!stat.isDirectory()) {
    throw new OverlayError("invalid_output", `Output path exists and is not a directory: ${outPath}`);
  }
  const outReal = realpathSync(outPath);
  if (
    outReal === sourceReal ||
    sourceReal.startsWith(outReal + sep) ||
    outReal === rootReal ||
    rootReal.startsWith(outReal + sep)
  ) {
    throw new OverlayError(
      "invalid_output",
      `Refusing to write overlay bundle into source or release directory: ${outPath}`,
    );
  }
  if (!isSafeReplaceableOutputDir(outReal)) {
    throw new OverlayError(
      "invalid_output",
      `Output directory is not empty and is not an existing web overlay bundle: ${outPath}`,
    );
  }
}

function atomicCommitDir(stagingDir, targetDir, sourceReal, rootReal) {
  assertSafeOutputTarget(targetDir, sourceReal, rootReal);
  mkdirSync(dirname(targetDir), { recursive: true, mode: 0o700 });
  if (!existsSync(targetDir)) {
    renameSync(stagingDir, targetDir);
    return;
  }
  const backupDir = `${targetDir}.kottos-backup-${process.pid}-${randomBytes(4).toString("hex")}`;
  renameSync(targetDir, backupDir);
  try {
    renameSync(stagingDir, targetDir);
  } catch (error) {
    try {
      renameSync(backupDir, targetDir);
    } catch { /* Best-effort restore. */ }
    throw error;
  }
  rmSync(backupDir, { recursive: true, force: true });
}

/**
 * Builds a web UI overlay bundle from a local Nostreka worktree into `out`.
 * Never modifies `root` (the unpacked release package) or `source` (the worktree).
 */
export async function buildWebOverlay({ source, root, out, signal }) {
  signal?.throwIfAborted();
  const sourcePath = resolve(source);
  const rootPath = resolve(root);
  const outPath = resolve(out);

  if (!existsSync(sourcePath) || !statSync(sourcePath).isDirectory()) {
    throw new OverlayError("invalid_overlay", `Overlay path is not a directory: ${sourcePath}`);
  }
  const sourceReal = realpathSync(sourcePath);
  const rootReal = realpathSync(rootPath);

  assertSafeOutputTarget(outPath, sourceReal, rootReal);

  for (const required of ["client/view/app.js", "client/view/view.css", "web/page/index.html"]) {
    if (!isRegularFileInside(sourceReal, join(sourceReal, required))) {
      throw new OverlayError(
        "invalid_overlay",
        `Overlay directory does not look like a Nostreka worktree (missing ${required}): ${sourceReal}`,
      );
    }
  }

  const geckoSource = join(rootReal, "client/view/gecko.html");
  if (!existsSync(geckoSource)) {
    throw new OverlayError(
      "invalid_package",
      `Unpacked package is missing client/view/gecko.html (${geckoSource}).`,
    );
  }

  // Verify no changes exist outside the supported web UI overlay layer.
  const { inputsDigest, releaseInputPaths, changedWebFiles } = inspectWorktreeChanges(sourceReal, rootReal);
  signal?.throwIfAborted();

  const { build } = await loadEsbuild(sourceReal);
  signal?.throwIfAborted();

  const stagingParent = dirname(outPath);
  mkdirSync(stagingParent, { recursive: true, mode: 0o700 });
  const stagingDir = join(
    stagingParent,
    `.kottos-overlay-staging-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  const viewOut = join(stagingDir, "client/view");
  const pageOut = join(stagingDir, "web/page");

  let committed = false;
  try {
    mkdirSync(viewOut, { recursive: true, mode: 0o700 });
    mkdirSync(pageOut, { recursive: true, mode: 0o700 });

    const clientDir = join(sourceReal, "client");

    // 1. Copy static view files + tet-small.svg + release gecko.html.
    const tetSmall = resolveSafeStaticFile(sourceReal, join(sourceReal, "overlay/src/zen/images/tet-small.svg"));
    if (!tetSmall) {
      throw new OverlayError("invalid_overlay", "Missing overlay/src/zen/images/tet-small.svg in overlay worktree.");
    }
    copyFileSync(tetSmall, join(viewOut, "tet-small.svg"));
    for (const name of STATIC_VIEW_FILES) {
      const file = resolveSafeStaticFile(sourceReal, join(sourceReal, "client/view", name));
      if (!file) {
        throw new OverlayError("invalid_overlay", `Missing client/view/${name} in overlay worktree.`);
      }
      copyFileSync(file, join(viewOut, name));
    }
    copyFileSync(geckoSource, join(viewOut, "gecko.html"));
    signal?.throwIfAborted();

    // 2. Bundle browser.js, link.js, app.js and view.css (matching client/build-view.js).
    const pagesResult = await build({
      absWorkingDir: clientDir,
      entryPoints: { browser: "browser-page.mjs", link: "link-page.mjs" },
      outdir: viewOut,
      bundle: true,
      format: "esm",
      target: ["firefox140", "chrome130", "safari18"],
      minify: true,
      metafile: true,
    });
    const bundledInputs = [...assertCleanMetafileInputs(pagesResult.metafile, sourceReal, clientDir, releaseInputPaths)];
    signal?.throwIfAborted();

    const appResult = await build({
      absWorkingDir: clientDir,
      entryPoints: ["view/app.js", "view/view.css"],
      outdir: viewOut,
      bundle: true,
      format: "esm",
      splitting: true,
      jsx: "automatic",
      target: ["firefox140", "chrome130", "safari18"],
      minify: true,
      metafile: true,
      loader: { ".woff2": "file", ".woff": "empty", ".ttf": "empty", ".svg": "dataurl" },
      external: ["./ui.js", "./bridge.js"],
    });
    bundledInputs.push(...assertCleanMetafileInputs(appResult.metafile, sourceReal, clientDir, releaseInputPaths));
    signal?.throwIfAborted();

    // Any bundled input missing from inputs.sha256 cannot be diffed against the release;
    // record supported ones explicitly as unverified_files so evidence never claims nothing changed.
    const changedSet = new Set(changedWebFiles);
    const unverifiedFiles = [];
    for (const rel of new Set(bundledInputs)) {
      if (releaseInputPaths.has(rel) || changedSet.has(rel)) continue;
      if (!isSupportedOverlayFile(rel)) {
        throw new OverlayError(
          "full_build_required",
          `Overlay requires a full build: bundled input outside the supported web UI layer is missing from inputs.sha256 (${rel}).`,
          { files: [rel] },
        );
      }
      unverifiedFiles.push(rel);
    }
    unverifiedFiles.sort();

    // 3. Pre-compress client/view assets (.gz and .br), matching client/build-view.js.
    for (const name of readdirSync(viewOut)) {
      if (!/\.(js|css|html|svg)$/.test(name)) continue;
      const file = join(viewOut, name);
      const { gzip, br } = compress(readFileSync(file));
      writeFileSync(file + ".gz", gzip);
      writeFileSync(file + ".br", br);
    }
    signal?.throwIfAborted();

    // 4. Copy allowed, non-private web/page/* files + overlay/nostreka/nostreka.svg.
    const webPageSrc = join(sourceReal, "web/page");
    ensureInsideRoot(sourceReal, webPageSrc);
    let excludedPrivateCount = 0;
    for (const entry of readdirSync(webPageSrc, { withFileTypes: true })) {
      const full = join(webPageSrc, entry.name);
      const rel = posix.join("web/page", entry.name);
      if (isPrivatePath(rel)) {
        excludedPrivateCount += 1;
        continue;
      }
      if (!ALLOWED_WEB_PAGE_EXTS.has(extname(entry.name).toLowerCase())) {
        excludedPrivateCount += 1;
        continue;
      }
      let resolvedFile = null;
      try {
        resolvedFile = resolveSafeStaticFile(sourceReal, full, { allowedExts: ALLOWED_WEB_PAGE_EXTS });
      } catch {
        excludedPrivateCount += 1;
        continue;
      }
      if (!resolvedFile) continue;
      copyFileSync(resolvedFile, join(pageOut, entry.name));
    }
    const logoSvg = resolveSafeStaticFile(sourceReal, join(sourceReal, "overlay/nostreka/nostreka.svg"));
    if (!logoSvg) {
      throw new OverlayError("invalid_overlay", "Missing overlay/nostreka/nostreka.svg in overlay worktree.");
    }
    copyFileSync(logoSvg, join(pageOut, "nostreka.svg"));
    signal?.throwIfAborted();

    // 5. Compute deterministic bundle hash and write overlay-manifest.json.
    const { sha256, files } = hashBundleFiles(stagingDir);
    const manifest = {
      version: OVERLAY_MANIFEST_VERSION,
      kind: OVERLAY_MANIFEST_KIND,
      sha256,
      base_release: readReleaseMetadata(rootReal),
      base_inputs_sha256: inputsDigest,
      changed_files: changedWebFiles,
      unverified_files: unverifiedFiles,
      excluded_private_files: excludedPrivateCount,
      files,
    };
    writeFileSync(join(stagingDir, OVERLAY_MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n");
    signal?.throwIfAborted();

    atomicCommitDir(stagingDir, outPath, sourceReal, rootReal);
    committed = true;

    return {
      ...manifest,
      source: sourceReal,
      bundle: realpathSync(outPath),
    };
  } finally {
    if (!committed) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}

/**
 * Stages a lightweight runtime view of `root` in `runtimeDir` that serves
 * `client/view/` and `web/page/` from `bundleDir` while keeping `root` untouched.
 */
export function stageOverlayRuntime({ root, bundleDir, runtimeDir }) {
  const rootReal = realpathSync(root);
  const bundleReal = realpathSync(bundleDir);
  const runtimePath = resolve(runtimeDir);

  mkdirSync(join(runtimePath, "web"), { recursive: true, mode: 0o700 });
  mkdirSync(join(runtimePath, "client"), { recursive: true, mode: 0o700 });

  // Copy entry files whose import.meta.url locates client/view/ and web/page/.
  copyFileSync(join(rootReal, "web/main.mjs"), join(runtimePath, "web/main.mjs"));
  copyFileSync(join(rootReal, "client/pages.mjs"), join(runtimePath, "client/pages.mjs"));

  // Symlink untouched release modules so server/host code comes directly from the release.
  for (const name of readdirSync(join(rootReal, "web"))) {
    if (name === "main.mjs" || name === "page") continue;
    symlinkSync(join(rootReal, "web", name), join(runtimePath, "web", name));
  }
  symlinkSync(join(rootReal, "client/NOTICES"), join(runtimePath, "client/NOTICES"));
  symlinkSync(join(rootReal, "shared"), join(runtimePath, "shared"));

  // Point static web assets at the built overlay bundle.
  symlinkSync(join(bundleReal, "client/view"), join(runtimePath, "client/view"));
  symlinkSync(join(bundleReal, "web/page"), join(runtimePath, "web/page"));

  return {
    runtimeDir: runtimePath,
    webMain: join(runtimePath, "web/main.mjs"),
  };
}

/**
 * Prepares an overlay from either a source worktree or a pre-built overlay bundle.
 */
export async function prepareOverlay({ overlay, root, bundleOut, runtimeDir, signal }) {
  const overlayPath = resolve(overlay);
  if (!existsSync(overlayPath) || !statSync(overlayPath).isDirectory()) {
    throw new OverlayError("invalid_overlay", `Overlay path is not a directory: ${overlayPath}`);
  }
  const overlayReal = realpathSync(overlayPath);
  const manifest = isPrebuiltOverlayBundle(overlayReal)
    ? { ...verifyOverlayBundle(overlayReal, root), source: overlayReal }
    : await buildWebOverlay({ source: overlayReal, root, out: bundleOut, signal });
  const runtime = stageOverlayRuntime({ root, bundleDir: manifest.bundle, runtimeDir });
  return { manifest, runtime };
}

const usage = `Usage:
  node kottos/overlay.mjs build --source <worktree> --out <dir> [--package <dir>]
  node kottos/overlay.mjs verify --bundle <dir> [--package <dir>]`;

async function main([command, ...args]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      source: { type: "string" },
      bundle: { type: "string" },
      out: { type: "string" },
      package: { type: "string", default: fileURLToPath(new URL(".release/nostreka-ai", import.meta.url)) },
    },
  });
  if (positionals.length) throw new Error(usage);

  const stopping = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(name, () => stopping.abort(new Error(`Interrupted by ${name}.`)));
  }

  if (command === "build" && values.source && values.out) {
    const result = await buildWebOverlay({
      source: values.source,
      root: values.package,
      out: values.out,
      signal: stopping.signal,
    });
    console.log(JSON.stringify({
      ok: true,
      kind: result.kind,
      sha256: result.sha256,
      source: result.source,
      bundle: result.bundle,
      base_release: result.base_release,
      changed_files: result.changed_files,
      unverified_files: result.unverified_files ?? [],
      file_count: Object.keys(result.files).length,
    }));
    return;
  }

  if (command === "verify" && values.bundle) {
    const result = verifyOverlayBundle(values.bundle, values.package);
    console.log(JSON.stringify({
      ok: true,
      kind: result.kind,
      sha256: result.sha256,
      bundle: result.bundle,
      base_release: result.base_release,
      changed_files: result.changed_files,
      unverified_files: result.unverified_files ?? [],
      file_count: Object.keys(result.files).length,
    }));
    return;
  }

  throw new Error(usage);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

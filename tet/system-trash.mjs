// SPDX-License-Identifier: MPL-2.0
// Moves a file or directory to the storage host's native system Trash without
// ever falling back to permanent deletion.
import { execFile as defaultExecFile } from "node:child_process";
import defaultFs from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(defaultExecFile);

function trashError(code, reason, message) {
  return Object.assign(new Error(message), {
    status: 409,
    code,
    reason,
    canPermanentDelete: true,
  });
}

function encodeTrashPath(p) {
  return p.split("/").map(seg => encodeURIComponent(seg)).join("/");
}

function formatDeletionDate(date) {
  const pad = n => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function findMountTopDir(fs, targetPath, targetDev) {
  let cur = resolve(targetPath);
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return cur;
    let st;
    try {
      st = fs.lstatSync(parent, { bigint: true });
    } catch {
      return cur;
    }
    if (st.dev !== targetDev) return cur;
    cur = parent;
  }
}

function isOwnedDirectory(fs, dirPath, uid) {
  let st;
  try {
    st = fs.lstatSync(dirPath, { bigint: true });
  } catch {
    return null;
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return null;
  if (uid !== null && st.uid !== BigInt(uid)) return null;
  return st;
}

function ensureXdgTrashSubdirs(fs, trashDir, uid) {
  try {
    fs.mkdirSync(trashDir, { recursive: true, mode: 0o700 });
    const st = isOwnedDirectory(fs, trashDir, uid);
    if (!st) return false;
    const filesDir = join(trashDir, "files");
    const infoDir = join(trashDir, "info");
    fs.mkdirSync(filesDir, { mode: 0o700, recursive: true });
    fs.mkdirSync(infoDir, { mode: 0o700, recursive: true });
    if (!isOwnedDirectory(fs, filesDir, uid) || !isOwnedDirectory(fs, infoDir, uid)) return false;
    fs.accessSync(filesDir, fs.constants.W_OK | fs.constants.X_OK);
    fs.accessSync(infoDir, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveLinuxTrashDir(fs, targetPath, targetStat, { env, uid }) {
  const xdgDataHome = env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME)
    ? resolve(env.XDG_DATA_HOME)
    : (env.HOME && isAbsolute(env.HOME) ? join(resolve(env.HOME), ".local/share") : null);

  let denied = false;
  if (xdgDataHome) {
    // Verify the parent of Home Trash lives on the same filesystem as targetPath.
    let probe = xdgDataHome;
    while (true) {
      try {
        const st = fs.lstatSync(probe, { bigint: true });
        if (st.dev === targetStat.dev) {
          const homeTrash = join(xdgDataHome, "Trash");
          if (ensureXdgTrashSubdirs(fs, homeTrash, uid)) {
            return { trashDir: homeTrash, topdir: null, relativeTo: null };
          }
          denied = true;
        }
        break;
      } catch (err) {
        if (err?.code === "EACCES" || err?.code === "EPERM") {
          denied = true;
          break;
        }
        const parent = dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
  }

  // Different volume or Home Trash unavailable: check FreeDesktop topdir trash (<mount>/.Trash/<uid> or <mount>/.Trash-<uid>).
  const topdir = findMountTopDir(fs, targetPath, targetStat.dev);
  if (uid === null) return { errorReason: "no-access" };

  const sharedTrash = join(topdir, ".Trash");
  try {
    const sharedStat = fs.lstatSync(sharedTrash, { bigint: true });
    if (sharedStat.isDirectory() && !sharedStat.isSymbolicLink() && (sharedStat.mode & 0o1000n) !== 0n) {
      const perUser = join(sharedTrash, String(uid));
      if (ensureXdgTrashSubdirs(fs, perUser, uid)) {
        return { trashDir: perUser, topdir, relativeTo: topdir };
      }
      denied = true;
    }
  } catch {
    // No sticky .Trash directory at mount root.
  }

  const fallbackTrash = join(topdir, `.Trash-${uid}`);
  if (ensureXdgTrashSubdirs(fs, fallbackTrash, uid)) {
    return { trashDir: fallbackTrash, topdir, relativeTo: topdir };
  }
  return { errorReason: denied ? "no-access" : "no-trash" };
}

function moveToLinuxTrash(targetPath, { fs, env, uid, now }) {
  if (env.NOSTREKA_TRASH_DISABLED === "1") {
    throw trashError("TRASH_UNAVAILABLE", "no-trash", "System Trash is disabled on this computer.");
  }
  let targetStat;
  try {
    targetStat = fs.lstatSync(targetPath, { bigint: true });
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw Object.assign(new Error("File not found."), { status: 404 });
    }
    throw trashError("TRASH_FAILED", "failed", "Could not inspect the item before moving it to Trash.");
  }

  const resolved = resolveLinuxTrashDir(fs, targetPath, targetStat, { env, uid });
  if (!resolved?.trashDir) {
    const reason = resolved?.errorReason ?? "no-trash";
    throw trashError(
      "TRASH_UNAVAILABLE",
      reason,
      reason === "no-access"
        ? "Cannot access system Trash on this computer."
        : "This disk has no accessible system Trash.",
    );
  }

  const { trashDir, relativeTo } = resolved;
  const infoDir = join(trashDir, "info");
  const filesDir = join(trashDir, "files");
  const baseName = basename(targetPath);
  const storedPath = relativeTo ? relative(relativeTo, targetPath) : targetPath;
  const deletionDate = formatDeletionDate(new Date(now()));
  const infoBody = `[Trash Info]\nPath=${encodeTrashPath(storedPath)}\nDeletionDate=${deletionDate}\n`;

  let chosenName = null;
  let infoFile = null;
  let destFile = null;
  for (let i = 1; i <= 1000; i++) {
    const candidate = i === 1 ? baseName : `${baseName}.${i}`;
    const candidateInfo = join(infoDir, `${candidate}.trashinfo`);
    const candidateDest = join(filesDir, candidate);
    if (fs.existsSync(candidateDest)) continue;
    let fd = null;
    try {
      fd = fs.openSync(candidateInfo, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      fs.writeFileSync(fd, infoBody, "utf8");
      chosenName = candidate;
      infoFile = candidateInfo;
      destFile = candidateDest;
      break;
    } catch (err) {
      if (err?.code === "EEXIST") continue;
      const reason = (err?.code === "EACCES" || err?.code === "EPERM") ? "no-access" : "failed";
      throw trashError("TRASH_FAILED", reason, `Could not write Trash metadata (${err?.code || "error"}).`);
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
  }
  if (!chosenName) {
    throw trashError("TRASH_FAILED", "failed", "Could not allocate a unique name in system Trash.");
  }

  try {
    fs.renameSync(targetPath, destFile);
  } catch (err) {
    try { fs.rmSync(infoFile, { force: true }); } catch { /* ignore */ }
    if (err?.code === "EXDEV") {
      throw trashError("TRASH_UNAVAILABLE", "no-trash", "System Trash is on a different volume than this file.");
    }
    const reason = (err?.code === "EACCES" || err?.code === "EPERM") ? "no-access" : "failed";
    throw trashError("TRASH_FAILED", reason, `Could not move to system Trash (${err?.code || "error"}).`);
  }

  return {
    trashed: true,
    trashKind: "xdg-trash",
    trashDir,
    trashPath: destFile,
    location: trashDir,
  };
}

const MACOS_JXA_TRASH = `
ObjC.import("Foundation");
function run(argv) {
  var url = $.NSURL.fileURLWithPath(argv[0]);
  var out = Ref();
  var err = Ref();
  var ok = $.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, out, err);
  if (!ok) {
    var msg = err[0] ? ObjC.unwrap(err[0].localizedDescription) : "Could not move to Trash.";
    var code = err[0] ? Number(err[0].code) : 0;
    return JSON.stringify({ ok: false, code: code, error: msg });
  }
  var dest = out[0] ? ObjC.unwrap(out[0].path) : null;
  return JSON.stringify({ ok: true, trashPath: dest });
}
`;

async function moveToMacosTrash(targetPath, { execFile, env }) {
  if (env.NOSTREKA_TRASH_DISABLED === "1") {
    throw trashError("TRASH_UNAVAILABLE", "no-trash", "System Trash is disabled on this computer.");
  }
  let stdout;
  try {
    const res = await execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", MACOS_JXA_TRASH, targetPath], {
      timeout: 15_000,
      maxBuffer: 256 * 1024,
    });
    stdout = String(res.stdout ?? "").trim();
  } catch (err) {
    throw trashError("TRASH_FAILED", "failed", err?.message || "Could not reach macOS Trash.");
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw trashError("TRASH_FAILED", "failed", "Could not confirm macOS Trash move.");
  }
  if (!parsed?.ok) {
    // NSFeatureUnsupportedError (3328) indicates a volume with no Trash support; 513 is permission denied.
    const unsupported = parsed?.code === 3328;
    const noAccess = parsed?.code === 513;
    throw trashError(
      unsupported ? "TRASH_UNAVAILABLE" : "TRASH_FAILED",
      unsupported ? "no-trash" : (noAccess ? "no-access" : "failed"),
      parsed?.error || "Could not move to macOS Trash.",
    );
  }
  const trashDir = parsed.trashPath ? dirname(parsed.trashPath) : "~/.Trash";
  return {
    trashed: true,
    trashKind: "macos-trash",
    trashDir,
    trashPath: parsed.trashPath ?? null,
    location: trashDir,
  };
}

async function moveToWindowsTrash(targetPath, { fs, execFile, env }) {
  if (env.NOSTREKA_TRASH_DISABLED === "1") {
    throw trashError("TRASH_UNAVAILABLE", "no-trash", "System Recycle Bin is disabled on this computer.");
  }
  const st = fs.lstatSync(targetPath);
  const method = st.isDirectory() ? "DeleteDirectory" : "DeleteFile";
  const script = `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::${method}($env:NOSTREKA_TRASH_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin')`;
  try {
    await execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      timeout: 15_000,
      env: { ...env, NOSTREKA_TRASH_TARGET: targetPath },
    });
  } catch (err) {
    throw trashError("TRASH_FAILED", "failed", err?.message || "Could not move to Recycle Bin.");
  }
  return {
    trashed: true,
    trashKind: "windows-recycle-bin",
    trashDir: null,
    trashPath: null,
    location: "Recycle Bin",
  };
}

export async function moveToSystemTrash(targetPath, options = {}) {
  const fs = options.fs ?? defaultFs;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const uid = options.uid !== undefined ? options.uid : (typeof process.getuid === "function" ? process.getuid() : null);
  const now = options.now ?? (() => Date.now());
  const execFile = options.execFile ?? execFileAsync;

  const resolvedTarget = resolve(targetPath);
  if (platform === "linux") {
    return moveToLinuxTrash(resolvedTarget, { fs, env, uid, now });
  }
  if (platform === "darwin") {
    return moveToMacosTrash(resolvedTarget, { execFile, env });
  }
  if (platform === "win32") {
    return moveToWindowsTrash(resolvedTarget, { fs, execFile, env });
  }
  throw trashError("TRASH_UNAVAILABLE", "no-trash", "System Trash is not supported on this platform.");
}

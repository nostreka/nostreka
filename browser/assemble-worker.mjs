// SPDX-License-Identifier: MPL-2.0
// Linux release builder only. All sources are local, pinned inputs.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { extract } from "./runtime.mjs";

const sources = ["__init__.py", "home.py", "service.py", "browser.py", "changes.js", "dialogs.js", "downloads.js", "picker.js", "passkeys.js", "grab.js", "kept.js", "login.js", "menu.js", "signins.js", "windows.js", "uploads.py", "loads.js", "gateway.py", "gecko.py",
  "host.py", "pixels.py", "protocol.py", "tab.py", "capture.js", "controls.js", "play.js", "map.js", "text.js"];
const system = new Set(["ld-linux-x86-64.so.2", "libc.so.6", "libm.so.6", "libmvec.so.1", "libdl.so.2",
  "librt.so.1", "libpthread.so.0", "libresolv.so.2", "libutil.so.1", "libanl.so.1"]);
const env = { PATH: "/usr/bin:/bin", LC_ALL: "C", SOURCE_DATE_EPOCH: "0" };

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function required(root, file) {
  const path = join(root, file);
  check(realpathSync(path).startsWith(realpathSync(root) + sep) && statSync(path).isFile() &&
    (file.endsWith("/__init__.py") || statSync(path).size > 0), "Invalid worker file " + file);
  return path;
}

// Inspect ELF metadata without executing a downloaded library or using the
// builder's dynamic loader to fill gaps in the staged dependency graph.
export function dependencies(text, file) {
  check(/Class:\s+ELF64/.test(text) && /Machine:\s+Advanced Micro Devices X86-64/i.test(text) &&
    /Type:\s+(?:DYN|EXEC)/.test(text), "Expected Linux x86-64 ELF in " + file);
  for (const [, version] of text.matchAll(/\bGLIBC_([\w.]+)/g)) {
    const [major, minor] = version.split(".").map(Number);
    check(major === 2 && minor <= 35, file + " requires GLIBC_" + version);
  }
  for (const [, paths] of text.matchAll(/\((?:RPATH|RUNPATH)\)[^\n]*\[([^\]]*)\]/g)) {
    check(paths.split(":").every(path => /^\$(ORIGIN|\{ORIGIN\})(\/|$)/.test(path)),
      "Non-relocatable library path in " + file);
  }
  const names = [...text.matchAll(/\(NEEDED\)[^\n]*\[([^\]]+)\]/g)].map(match => match[1]);
  check(names.every(name => /^[\w+.-]+\.so(?:\.[\w.-]+)?$/.test(name)), "Invalid SONAME in " + file);
  return names;
}

function inspect(file) {
  return dependencies(execFileSync("/usr/bin/readelf", ["-WhdV", file], { env, encoding: "utf8" }), file);
}

// liblz4 is loaded by ctypes and therefore has no DT_NEEDED edge.
export function nativeLibraries(worker, native, read = inspect) {
  const lib = join(worker, "lib");
  const pixelDeps = read(required(worker, "remote_tabs/libpixels.so"));
  check(pixelDeps.some(name => name.startsWith("libdeflate.so.")), "libpixels.so needs shared libdeflate.");
  const jxl = pixelDeps.find(name => name.startsWith("libjxl.so."));
  const [major, minor] = (jxl ?? "").slice("libjxl.so.".length).split(".").map(Number);
  check(major >= 1 || (major === 0 && minor >= 11), "libpixels.so needs shared JPEG XL 0.11 or newer.");
  const needed = new Set(["liblz4.so.1", ...pixelDeps, ...read(required(worker, "remote_tabs/libconfine.so")),
    ...read(required(worker, "bin/python3"))]);
  for (const entry of readdirSync(lib, { recursive: true, withFileTypes: true })) {
    if (!entry.isDirectory() && /\.so(\.|$)/.test(entry.name)) {
      check(!system.has(entry.name), "Do not bundle glibc or its loader.");
      for (const name of read(join(entry.parentPath, entry.name))) needed.add(name);
    }
  }
  const bundled = [];
  for (const name of needed) {
    if (system.has(name)) continue;
    const dest = join(lib, name);
    if (!existsSync(dest) && native && !name.startsWith("libpython")) {
      copyFileSync(required(native, "lib/" + name), dest);
    }
    for (const child of read(required(lib, name))) needed.add(child);
    if (!name.startsWith("libpython")) bundled.push(name);
  }
  return bundled.sort();
}

export function verifyWorker(worker, read = inspect) {
  for (const file of sources) required(worker, "remote_tabs/" + file);
  required(worker, "bench/fixture.html");
  accessSync(required(worker, "bin/python3"), constants.X_OK);
  const notices = readFileSync(required(worker, "NOTICES"), "utf8");
  check(/^Remote Tabs [a-f0-9]{40}\nCPython SHA256 [a-f0-9]{64}\nNative SHA256 [a-f0-9]{64}\n/.test(notices),
    "Missing pinned source information in NOTICES.");
  const parts = notices.split(/^=== (.+) ===\n/m);
  for (const component of ["Remote Tabs", "CPython", ...nativeLibraries(worker, null, read)]) {
    const i = parts.indexOf(component);
    check(i > 0 && parts[i + 1]?.trim(), "Missing notice for " + component);
  }
}

async function verifiedArchive(input, prefix, dir) {
  const file = resolve(dir, input.path);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  check(hash.digest("hex") === input.sha256, "Mismatched " + prefix + " archive digest.");
  return file;
}

async function pinnedSource(input, dir) {
  const { revision } = input;
  check(/^[a-f0-9]{40}$/.test(revision), "Expected a full Remote Tabs revision.");
  if (input.sha256 !== undefined) {
    const archive = await verifiedArchive(input, "Remote Tabs", dir);
    // get-tar-commit-id reads just the initial two tar blocks and closes stdin.
    const commit = execFileSync("/usr/bin/git", ["get-tar-commit-id"],
      { input: readFileSync(archive).subarray(0, 1024), env, encoding: "utf8" });
    check(commit.trim() === revision, "Mismatched Remote Tabs archive revision.");
    return file => execFileSync("/usr/bin/bsdtar", ["-xOf", archive, file], { env, encoding: "utf8" });
  }
  const git = (...args) => execFileSync("/usr/bin/git", ["--no-optional-locks", "-C", resolve(dir, input.path), ...args],
    { env, encoding: "utf8" });
  check(git("rev-parse", "HEAD").trim() === revision &&
    !git("status", "--porcelain", "--untracked-files=normal").trim(), "Expected the clean pinned Remote Tabs checkout.");
  return file => git("show", revision + ":" + file);
}

async function assemble(spec, output) {
  check(process.platform === "linux" && process.arch === "x64" && process.getuid() !== 0,
    "Build as an unprivileged Linux x86-64 user.");
  const dir = dirname(resolve(spec));
  const { remoteTabs, python, native } = JSON.parse(readFileSync(spec, "utf8"));
  const revision = remoteTabs.revision;
  const source = await pinnedSource(remoteTabs, dir);
  const dest = resolve(output, "worker");
  check(!existsSync(dest), "Use a fresh worker directory.");
  mkdirSync(resolve(output), { recursive: true });
  const temp = mkdtempSync(join(resolve(output), ".assemble-"));
  try {
    extract(await verifiedArchive(python, "python", dir), temp, "python");
    extract(await verifiedArchive(native, "native", dir), temp, "native");
    const worker = join(temp, "python");
    const sdk = join(temp, "native");
    const notices = ["Remote Tabs " + revision, "CPython SHA256 " + python.sha256, "Native SHA256 " + native.sha256,
      "=== Remote Tabs ===", source("LICENSE"), "=== CPython ===", readFileSync(required(worker, "NOTICES"), "utf8")];
    mkdirSync(join(worker, "remote_tabs"));
    mkdirSync(join(worker, "bench"));
    for (const file of sources.concat("pixels.c", "confine.c")) {
      writeFileSync(join(worker, "remote_tabs", file), source("remote_tabs/" + file));
    }
    writeFileSync(join(worker, "bench/fixture.html"), source("bench/fixture.html"));
    required(sdk, "include/libdeflate.h");
    required(sdk, "include/jxl/encode.h");
    execFileSync("/usr/bin/cc", ["-O3", "-std=c11", "-fPIC", "-shared", "-DHAVE_JXL", "-I" + join(sdk, "include"),
      "-Wl,--build-id=none", "-Wl,-z,defs", "-o", "remote_tabs/libpixels.so", "remote_tabs/pixels.c",
      required(sdk, "lib/libdeflate.so"), required(sdk, "lib/libjxl.so")], { cwd: worker, env });
    // Firefox loads this instead of Mesa. It locks the process before pages can draw with WebGL.
    execFileSync("/usr/bin/cc", ["-O2", "-std=gnu11", "-fPIC", "-shared", "-Wl,--build-id=none", "-Wl,-z,defs",
      "-o", "remote_tabs/libconfine.so", "remote_tabs/confine.c", "-ldl"], { cwd: worker, env });
    for (const name of nativeLibraries(worker, sdk)) {
      notices.push("=== " + name + " ===", readFileSync(required(sdk, "notices/" + name), "utf8"));
    }
    writeFileSync(join(worker, "NOTICES"), notices.join("\n") + "\n");
    verifyWorker(worker);
    renameSync(worker, dest);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.umask(0o077);
  assemble(...process.argv.slice(2)).catch(error => {
    console.error("Could not assemble the Browser worker.", error.message);
    process.exitCode = 1;
  });
}

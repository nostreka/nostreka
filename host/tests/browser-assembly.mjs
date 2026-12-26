// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dependencies, nativeLibraries, verifyWorker } from "../../browser/assemble-worker.mjs";

// Exercise the Linux readelf parser and dependency traversal on any builder.
function elf(...needed) {
  return ["  Class: ELF64", "  Machine: Advanced Micro Devices X86-64", "  Type: DYN (Shared object file)",
    "  0x0010: Name: GLIBC_2.35  Flags: none  Version: 2",
    ...needed.map(name => " 0x0000000000000001 (NEEDED) Shared library: [" + name + "]")].join("\n");
}

// Catches binaries from a different target, a newer libc or a builder-only loader path.
test("only relocatable x64 binaries on the glibc baseline qualify", () => {
  const valid = elf("libc.so.6") + "\n (RUNPATH) Library runpath: [$ORIGIN/../lib]";
  assert.deepEqual(dependencies(valid, "worker"), ["libc.so.6"]);
  for (const invalid of [valid.replace("GLIBC_2.35", "GLIBC_2.36"), valid.replace("GLIBC_2.35", "GLIBC_ABI_DT_RELR"),
    valid.replace("X86-64", "AArch64"), valid.replace("$ORIGIN", "/builder"), elf("/usr/lib/libz.so.1")]) {
    assert.throws(() => dependencies(invalid, "worker"));
  }
});

// A local copy of JPEG XL on the release machine must never hide an incomplete archive.
test("copy and re-verify the codec and Python closure including notices and the service module", t => {
  const base = mkdtempSync(join(tmpdir(), "worker-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const worker = join(base, "worker"), sdk = join(base, "sdk");
  for (const dir of ["worker/bin", "worker/lib/python3.12/lib-dynload", "worker/remote_tabs", "worker/bench", "sdk/lib"]) {
    mkdirSync(join(base, dir), { recursive: true });
  }
  writeFileSync(join(worker, "bin/python3"), elf("libc.so.6", "libpython3.12.so.1.0"), { mode: 0o755 });
  writeFileSync(join(worker, "lib/libpython3.12.so.1.0"), elf("libm.so.6"));
  writeFileSync(join(worker, "lib/python3.12/lib-dynload/_ctypes.so"), elf("libffi.so.8"));
  writeFileSync(join(worker, "remote_tabs/libpixels.so"), elf("libdeflate.so.0", "libjxl.so.0.11"));
  writeFileSync(join(worker, "remote_tabs/libconfine.so"), elf("libc.so.6"));
  const libraries = { "libdeflate.so.0": [], "liblz4.so.1": [], "libffi.so.8": [],
    "libjxl.so.0.11": ["libbrotlienc.so.1", "libhwy.so.1"], "libbrotlienc.so.1": ["libbrotlicommon.so.1"],
    "libbrotlicommon.so.1": [], "libhwy.so.1": ["libstdc++.so.6"], "libstdc++.so.6": ["libgcc_s.so.1"],
    "libgcc_s.so.1": ["libc.so.6"] };
  for (const [name, needs] of Object.entries(libraries)) writeFileSync(join(sdk, "lib", name), elf(...needs));
  const read = path => dependencies(readFileSync(path, "utf8"), path);
  const names = nativeLibraries(worker, sdk, read);
  assert.deepEqual(names, Object.keys(libraries).sort());
  for (const file of ["__init__.py", "home.py", "service.py", "browser.py", "gateway.py", "gecko.py",
    "host.py", "pixels.py", "protocol.py", "tab.py", "capture.js", "changes.js", "controls.js", "dialogs.js", "downloads.js", "grab.js", "kept.js", "loads.js", "login.js", "map.js", "menu.js", "passkeys.js", "picker.js", "play.js", "signins.js", "text.js", "uploads.py", "windows.js"]) {
    writeFileSync(join(worker, "remote_tabs", file), "source");
  }
  writeFileSync(join(worker, "bench/fixture.html"), "fixture");
  const notices = ["Remote Tabs " + "a".repeat(40), "CPython SHA256 " + "b".repeat(64),
    "Native SHA256 " + "c".repeat(64), ...["Remote Tabs", "CPython", ...names].map(n => "=== " + n + " ===\nlicense")].join("\n");
  writeFileSync(join(worker, "NOTICES"), notices);
  verifyWorker(worker, read);
  const play = join(worker, "remote_tabs/play.js");
  rmSync(play);
  assert.throws(() => verifyWorker(worker, read), /play\.js/);
  writeFileSync(play, "source");
  writeFileSync(join(worker, "NOTICES"), notices.replace("=== libhwy.so.1 ===\nlicense", ""));
  assert.throws(() => verifyWorker(worker, read), /Missing notice for libhwy/);
  writeFileSync(join(worker, "NOTICES"), notices);
  rmSync(join(worker, "lib/libbrotlicommon.so.1"));
  assert.throws(() => verifyWorker(worker, read), /libbrotlicommon/);
  rmSync(join(worker, "remote_tabs/service.py"));
  assert.throws(() => verifyWorker(worker, read), /service\.py/);
});

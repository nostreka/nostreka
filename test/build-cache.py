# SPDX-License-Identifier: MPL-2.0
"""Exercise the build scripts with tiny local upstreams and no network or compiler."""

from concurrent.futures import ThreadPoolExecutor
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


def write(path, data="stub\n", executable=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data)
    if executable:
        path.chmod(0o755)


def archive(path, files):
    with tarfile.open(path, "w:gz") as package:
        for name, data in files.items():
            entry = tarfile.TarInfo(name)
            entry.size = len(data.encode())
            package.addfile(entry, io.BytesIO(data.encode()))
    return f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}\n"


class BuildCache(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.a, self.b = self.base / "one", self.base / "two"
        self.inputs = self.base / "inputs"
        self.cache = self.base / "cache"
        self.bin = self.base / "bin"
        self.env = dict(os.environ, PATH=f"{self.bin}:{os.environ['PATH']}",
                        NOSTREKA_BUILD_CACHE=str(self.cache), SESZAT_INPUTS=str(self.inputs),
                        NOSTREKA_HOST_BIN_DIR=str(self.bin), NOSTREKA_REVISION="a" * 40,
                        FIXTURE=str(self.base), SESZAT_TARGET="linux-x64")

    def fixture(self):
        tracked = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT).decode().split("\0")
        for name in filter(None, tracked):
            dest = self.a / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, dest)
        script = (self.a / "build-seszat.sh").read_text()
        release = re.search(r"^release=(.+)$", script, re.M)[1]
        origin = self.base / "origin"
        origin.mkdir()
        patch = "--- a/text\n+++ b/text\n@@ -1 +1 @@\n-stub\n+patched\n"
        write(self.a / "seszat/standalone.patch", patch)
        write(self.a / "seszat/werift.patch", patch)
        sums = archive(origin / f"seszat-{release}-source.tar.gz", {"src/text": "stub\n"})
        for package in ["contracts", "sdk", "server"]:
            manifest = {"name": "@seszat/" + package, "version": release, "dependencies": {}}
            entry = "bin.mjs" if package == "server" else "index.js"
            sums += archive(origin / f"seszat-{package}-{release}.tgz", {
                "package/package.json": json.dumps(manifest), "package/dist/" + entry: "code"})
        write(self.a / "seszat/SHA256SUMS", sums)
        tasks = "".join(archive(origin / f"ntsk-{target}.tar.gz",
                                {"ntsk": "bin", "LICENSE": "L", "NOTICE": "N"})
                        for target in ["linux-x64", "darwin-arm64"])
        tasks += archive(origin / "tasks-source.tar.gz", {"src/text": "original"})
        write(self.a / "tasks/SHA256SUMS", tasks)
        write(self.a / "client/remote-tabs.sha256",
              archive(origin / ("remote-tabs-" + "c"*40 + ".tar.gz"), {"root/viewer": "js"}))

        # Let stage.py inspect the same archives and native module layout as in a real build.
        modules = self.base / "modules"
        for node in ["node-linux-x64", "node-bin-darwin-arm64"]:
            write(modules / node / "bin/node", executable=True)
            write(modules / node / "LICENSE")
        stage = self.a / "seszat/stage.py"
        stage.write_text(re.sub("[a-f0-9]{64}", hashlib.sha256(b"stub\n").hexdigest(), stage.read_text()))
        for path in ["effect/src", "effect/ai-docs", "node-pty/third_party/conpty",
                     "onnxruntime-node/script", "onnxruntime-node/lib"]:
            (modules / path).mkdir(parents=True)
        for name in [".package-lock.json", "effect/AGENTS.md", "effect/CLAUDE.md", "werift/text",
                     "@1password/sdk/dist/sdk.js", "@1password/sdk-core/nodejs/core_bg.wasm",
                     "koffi/LICENSE.txt", "ffi-rs/LICENSE", "onnxruntime-node/bin/napi-v6/darwin/arm64/libonnxruntime.1.31.1.dylib"]:
            write(modules / name)
        for target in ["linux-x64", "darwin-arm64"]:
            mac = target.startswith("darwin")
            abi = target if mac else target + "-gnu"
            for name in [f"@ff-labs/fff-bin-{abi}", f"@koromix/koffi-{target}", f"@yuuang/ffi-rs-{abi}",
                         "@transcribe-cpp/darwin-arm64-metal" if mac else "@transcribe-cpp/linux-x64-cpu-vulkan"]:
                write(modules / name / "package.json")
            write(modules / "node-pty/prebuilds" / target / "pty.node")
            ort = modules / "onnxruntime-node/bin/napi-v6" / target.replace("-", "/")
            write(ort / "onnxruntime_binding.node")
            write(ort / ("libonnxruntime.1.dylib" if mac else "libonnxruntime.so.1"))

        write(self.bin / "nostreka-ai", executable=True)
        write(self.bin / "nostreka-install", executable=True)
        write(self.bin / "rust-notices/THIRD_PARTY_NOTICES")
        write(self.bin / "curl", """#!/bin/sh
set -eu
while [ "$1" != -o ]; do shift; done
echo "$(basename "$2")" >> "$FIXTURE/downloads"
cp "$FIXTURE/origin/$(basename "$2")" "$2"
""", True)
        write(self.bin / "npm", """#!/bin/sh
set -eu
if [ "$1" = --version ]; then echo 11; exit; fi
if [ "$3" = client ]; then mkdir -p client/node_modules; else cp -R "$FIXTURE/modules" "$3/node_modules"; fi
""", True)
        write(self.bin / "pnpm", """#!/bin/sh
set -eu
case "$1" in
  --version) echo "${TOOLCHAIN:-12}" ;;
  install) test "$2" = --frozen-lockfile; grep -q patched text; mkdir node_modules ;;
  build) echo build >> "$FIXTURE/builds"
         if [ -n "${INTERRUPT:-}" ]; then kill -TERM "$$"; fi ;;
  run) mkdir artifacts; cp "$FIXTURE"/origin/*.tgz artifacts/
       if [ -n "${BAD_PACK:-}" ]; then echo bad > "$(echo artifacts/seszat-server-*.tgz)"; fi ;;
esac
""", True)
        write(self.bin / "node", """#!/bin/sh
set -eu
case "$1" in
  --version) echo v24 ;;
  ai-release.mjs) echo null > "$3/release.json" ;;
  client/build-view.js) mkdir -p "$2"; echo notices > "$2/../NOTICES"
    for file in index.html app.js view.css preview.html gecko.html; do echo view > "$2/$file"; done ;;
esac
""", True)
        shutil.copytree(self.a, self.b)

    def build(self, root, mode, ok=True, **env):
        result = subprocess.run(["bash", "build-seszat.sh", mode], cwd=root, env={**self.env, **env},
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=60)
        self.assertEqual(result.returncode == 0, ok, result.stdout)
        return result.stdout

    def test_packages(self):
        self.fixture()
        with ThreadPoolExecutor(2) as pool:
            for mode in ["--upstream", "--package"]:
                list(pool.map(lambda root: self.build(root, mode), (self.a, self.b)))
        self.assertEqual(len((self.base / "downloads").read_text().splitlines()), 8)
        for root in (self.a, self.b):
            package = root / "build/archives/nostreka-ai-linux-x64.tar.gz"
            self.assertEqual(package.with_suffix(".gz.sha256").read_text().split()[0],
                             hashlib.sha256(package.read_bytes()).hexdigest())
        builds = self.base / "builds"
        self.assertEqual(builds.read_text(), "build\n")
        entry, = (self.cache / "engine").glob("*/SHA256SUMS")
        archive = next(entry.parent.glob("*server*.tgz"))

        def size():
            return sum(p.stat().st_blocks * 512 for root in (self.cache, self.inputs)
                       for p in root.rglob("*") if p.is_file())

        cold = size()
        self.build(self.a, "--prepare")
        self.assertTrue((self.a / "build/packlab/engine/node_modules").is_dir())
        self.assertFalse((self.b / "build/packlab/engine").exists())
        self.build(self.b, "--package")
        self.assertEqual(size(), cold)
        print(f"Shared fixture files, cold {cold} bytes, warm {size()} bytes")
        self.assertEqual(builds.read_text(), "build\n")
        self.build(self.b, "--client")
        archive.write_bytes(b"corrupt")
        self.build(self.a, "--package")
        self.assertEqual(builds.read_text(), "build\nbuild\n")
        self.assertTrue(tarfile.is_tarfile(archive))
        write(self.a / "client/main.mjs", "updated")
        self.build(self.a, "--restage")
        stage = "build/seszat" if os.uname().sysname == "Linux" else "build/packlab/linux-x64/seszat"
        self.assertEqual((self.a / stage / "client/main.mjs").read_text(), "updated")
        self.assertNotEqual((self.b / stage / "client/main.mjs").read_text(), "updated")
        stamp = self.a / stage / "engine.sha256"
        before = stamp.read_bytes()
        write(self.a / "seszat/launcher", "changed")
        self.assertIn("Engine inputs changed", self.build(self.a, "--restage", ok=False))
        for fault in ["INTERRUPT", "BAD_PACK"]:
            output = self.build(self.a, "--package", ok=False, **{fault: "1"})
            self.assertIn("SIGTERM" if fault == "INTERRUPT" else "gzip", output)
            self.assertEqual(list((self.cache / "engine").glob("*/SHA256SUMS")), [entry])
            self.assertEqual(stamp.read_bytes(), before)
        self.build(self.a, "--package")
        self.assertNotEqual(stamp.read_bytes(), before)
        self.build(self.a, "--package", TOOLCHAIN="13")
        self.build(self.a, "--package", SESZAT_TARGET="darwin-arm64")
        self.assertEqual(len(list((self.cache / "engine").glob("*/SHA256SUMS"))), 4)

    def test_inputs(self):
        self.fixture()
        self.build(self.a, "--upstream")
        path = self.inputs / "tasks/ntsk-linux-x64.tar.gz"
        original = path.read_bytes()
        path.write_bytes(b"bad")
        self.build(self.a, "--upstream")
        self.assertEqual(path.read_bytes(), original)
        origin = self.base / "origin"
        pins = archive(origin / path.name, {"ntsk": "v2"})
        pins += archive(origin / "tasks-source.tar.gz", {"src/text": "v2"})
        write(self.b / "tasks/SHA256SUMS", pins)
        self.build(self.b, "--upstream")
        self.assertEqual(path.read_bytes(), original)
        other, = path.parent.glob("by-manifest/*/" + path.name)
        self.assertNotEqual(other.read_bytes(), original)
        # sources.py resolves the manifest from HEAD even when another checkout owns the flat files.
        self.commit(self.b, "tasks/SHA256SUMS", "seszat/SHA256SUMS", "client/remote-tabs.sha256")
        subprocess.run(["python3", "-B", "-c", "import sources; sources.LIBRARIES = {}; sources.build(True)"],
                       cwd=self.b, env=self.env, check=True, capture_output=True)
        source, = (self.b / "build/archives").glob("*-source.tar")
        with tarfile.open(source) as bundle:
            tasks, = (name for name in bundle.getnames() if name.endswith("/upstream/tasks-source.tar.gz"))
            self.assertEqual(bundle.extractfile(tasks).read(), (origin / "tasks-source.tar.gz").read_bytes())
        other.write_bytes(b"broken")
        (self.base / "origin" / path.name).write_bytes(b"bad download")
        self.build(self.b, "--upstream", ok=False)
        self.assertEqual(other.read_bytes(), b"broken")

    def commit(self, repo, *files):
        subprocess.run(["git", "init", "-q", repo], check=True)
        subprocess.run(["git", "-C", repo, "add", *files], check=True)
        subprocess.run(["git", "-C", repo, "-c", "user.name=Builder", "-c", "user.email=build@example.invalid",
                        "-c", "commit.gpgsign=false", "commit", "-qm", "source"], check=True)

    def test_zen(self):
        origin = self.base / "origin"

        def git(repo, *args):
            return subprocess.check_output(["git", "-C", repo, *args], text=True, env=self.env).strip()

        write(origin / "file", "old")
        self.commit(origin, "file")
        write(origin / "file")
        self.commit(origin, "file")
        revision = git(origin, "rev-parse", "HEAD")
        self.env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0=f"url.{origin.as_uri()}.insteadOf",
                        GIT_CONFIG_VALUE_0="https://github.com/zen-browser/desktop.git")
        for checkout in (self.a, self.b):
            checkout.mkdir()
            git(checkout, "init", "-q")
            subprocess.run(["python3", ROOT / "seszat/cache.py", "zen", checkout, revision],
                           env=self.env, check=True)
            git(checkout, "checkout", "-q", "--detach", revision)
            self.assertEqual((checkout / "file").read_text(), "stub\n")
            if checkout == self.a:
                origin.rename(self.base / "offline")
                write(checkout / "file", "local")
        (self.base / "offline").rename(origin)
        repo = self.cache / "zen" / revision
        shutil.rmtree(repo / "objects")
        checkout = self.base / "recovered"
        checkout.mkdir()
        git(checkout, "init", "-q")
        subprocess.run(["python3", ROOT / "seszat/cache.py", "zen", checkout, revision],
                       env=self.env, check=True, capture_output=True)
        self.assertEqual(git(checkout, "show", "FETCH_HEAD:file"), "stub")
        shutil.rmtree(self.cache)
        self.assertEqual(git(self.a, "show", "HEAD:file"), "stub")
        self.assertEqual(git(self.b, "show", "HEAD:file"), "stub")


if __name__ == "__main__":
    unittest.main()

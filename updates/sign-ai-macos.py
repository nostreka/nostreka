#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Sign and notarize every Mach-O binary inside nostreka-ai-darwin-arm64.tar.gz."""

import argparse
import base64
import gzip
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

DEVELOPER_ID_G2_URL = "https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer"
DEVELOPER_ID_G2_SHA256 = "f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a"
MACHO_MAGICS = frozenset({
    "cffaedfe",  # MH_MAGIC_64
    "cefaedfe",  # MH_MAGIC
    "cafebabe",  # FAT_MAGIC
    "cafebabf",  # FAT_MAGIC_64
    "feedfacf",  # MH_CIGAM_64
    "feedface",  # MH_CIGAM
    "bebafeca",  # FAT_CIGAM
})


# The host runs from an app bundle. `nostreka-ai` in the archive root links to its executable.
APP = "Nostreka AI.app"
HOST = f"{APP}/Contents/MacOS/nostreka-ai"


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def is_macho(path: Path) -> bool:
    try:
        with path.open("rb") as f:
            magic = f.read(4).hex()
        return magic in MACHO_MAGICS
    except OSError:
        return False


def find_macho_binaries(root: Path) -> list[Path]:
    binaries = []
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            if path == root / "nostreka-ai" and os.readlink(path) == HOST:
                continue
            raise SystemExit(f"Unexpected symlink in Nostreka AI archive: {path}")
        if path.is_file() and is_macho(path):
            binaries.append(path)
    return binaries


def extract_tar_gz(archive: Path, dest: Path) -> Path:
    with tarfile.open(archive, "r:gz") as tf:
        try:
            tf.extractall(dest, filter="data")
        except TypeError:
            tf.extractall(dest)
    entries = list(dest.iterdir())
    if len(entries) != 1 or entries[0].name != "nostreka-ai" or not entries[0].is_dir():
        raise SystemExit(f"Expected single top-level nostreka-ai/ directory, found: {[e.name for e in entries]}")
    return entries[0]


def pack_tar_gz(stage: Path, output: Path) -> None:
    def release_entry(entry: tarfile.TarInfo) -> tarfile.TarInfo:
        entry.uid = entry.gid = entry.mtime = 0
        entry.uname = entry.gname = ""
        entry.mode = 0o755 if entry.isdir() or (entry.mode & 0o111) else 0o644
        return entry

    tmp_out = output.with_suffix(output.suffix + ".tmp")
    with gzip.GzipFile(tmp_out, "wb", compresslevel=4, mtime=0) as stream:
        with tarfile.open(fileobj=stream, mode="w") as archive:
            archive.add(stage, arcname="nostreka-ai", filter=release_entry)
    os.replace(tmp_out, output)


def find_openssl() -> str:
    for candidate in (
        "/opt/homebrew/opt/openssl@3/bin/openssl",
        "/opt/homebrew/bin/openssl",
        "/usr/local/opt/openssl@3/bin/openssl",
    ):
        if Path(candidate).is_file() and os.access(candidate, os.X_OK):
            return candidate
    return "openssl"


def setup_temp_keychain(work: Path, p12: Path, p12_password: str) -> tuple[Path, list[str], str]:
    orig_raw = subprocess.check_output(["security", "list-keychains", "-d", "user"], text=True)
    original_keychains = [
        line.strip().strip('"') for line in orig_raw.splitlines() if line.strip()
    ]

    keychain = work / "nostreka-ai-sign.keychain-db"
    kc_pass = base64.b64encode(secrets.token_bytes(32)).decode("ascii")

    run("security", "create-keychain", "-p", kc_pass, str(keychain))
    run("security", "set-keychain-settings", "-lut", "3600", str(keychain))
    run("security", "unlock-keychain", "-p", kc_pass, str(keychain))
    run(
        "security",
        "list-keychains",
        "-d",
        "user",
        "-s",
        str(keychain),
        *original_keychains,
        "/Library/Keychains/System.keychain",
    )

    # Ensure Developer ID G2 intermediate CA is present in the temporary keychain.
    g2_cer = work / "DeveloperIDG2CA.cer"
    with urllib.request.urlopen(DEVELOPER_ID_G2_URL, timeout=30) as resp:
        g2_bytes = resp.read()
    g2_digest = hashlib.sha256(g2_bytes).hexdigest()
    if g2_digest != DEVELOPER_ID_G2_SHA256:
        raise SystemExit(f"Unexpected DeveloperIDG2CA.cer SHA-256: {g2_digest}")
    g2_cer.write_bytes(g2_bytes)
    run("security", "import", str(g2_cer), "-k", str(keychain), "-t", "cert", "-f", "x509", stdout=subprocess.DEVNULL)

    # Import Developer ID .p12 using OpenSSL extraction fallback for OpenSSL 3 PBES2 / legacy PKCS#12.
    p12_pass_file = work / ".p12-pass"
    p12_pass_file.write_text(p12_password, encoding="utf-8")
    p12_pass_file.chmod(0o600)
    try:
        imported = subprocess.run(
            [
                "security",
                "import",
                str(p12),
                "-k",
                str(keychain),
                "-P",
                p12_password,
                "-T",
                "/usr/bin/codesign",
                "-T",
                "/usr/bin/security",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        if imported.returncode != 0:
            openssl_bin = find_openssl()
            cert_pem = work / "certificate.pem"
            key_der = work / "private-key.der"
            last_err = ""
            ok = False
            for extra in ([], ["-legacy"]):
                r1 = subprocess.run(
                    [openssl_bin, "pkcs12", "-in", str(p12), "-passin", f"file:{p12_pass_file}", *extra, "-nokeys", "-clcerts", "-out", str(cert_pem)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                if r1.returncode != 0:
                    last_err = r1.stderr.strip()
                    continue
                for rsa_flags in (["-traditional"], []):
                    p_key = subprocess.Popen(
                        [openssl_bin, "pkcs12", "-in", str(p12), "-passin", f"file:{p12_pass_file}", *extra, "-nocerts", "-nodes"],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                    )
                    r2 = subprocess.run(
                        [openssl_bin, "rsa", *rsa_flags, "-outform", "DER", "-out", str(key_der)],
                        stdin=p_key.stdout,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.PIPE,
                        text=True,
                    )
                    _, p_err = p_key.communicate()
                    if p_key.returncode == 0 and r2.returncode == 0 and key_der.is_file() and key_der.stat().st_size > 0:
                        ok = True
                        break
                    last_err = (r2.stderr or p_err.decode("utf-8", "replace")).strip()
                if ok:
                    break
            if not ok:
                raise SystemExit(
                    f"Failed to import Developer ID PKCS#12 certificate "
                    f"(security: {imported.stderr.strip()}; {openssl_bin}: {last_err})"
                )
            run("security", "import", str(key_der), "-k", str(keychain), "-t", "priv", "-f", "openssl", "-T", "/usr/bin/codesign", "-T", "/usr/bin/security", stdout=subprocess.DEVNULL)
            run("security", "import", str(cert_pem), "-k", str(keychain), "-f", "x509", stdout=subprocess.DEVNULL)
            key_der.unlink(missing_ok=True)
    finally:
        p12_pass_file.unlink(missing_ok=True)

    run(
        "security",
        "set-key-partition-list",
        "-S",
        "apple-tool:,apple:,codesign:",
        "-s",
        "-k",
        kc_pass,
        str(keychain),
        stdout=subprocess.DEVNULL,
    )

    identities = subprocess.check_output(
        ["security", "find-identity", "-v", "-p", "codesigning", str(keychain)],
        text=True,
    )
    matches = re.findall(r'([0-9A-F]{40}) "(Developer ID Application: [^"]+)"', identities)
    if len(matches) != 1:
        raise SystemExit(f"Expected exactly 1 valid Developer ID Application identity in temporary keychain, got:\n{identities}")
    fingerprint, label = matches[0]
    print(f"Using signing identity: {label} ({fingerprint})", flush=True)
    return keychain, original_keychains, fingerprint


def sign_binaries(root: Path, binaries: list[Path], identity: str, keychain: Path, work: Path) -> None:
    node_path = root / "node"
    host_path = root / HOST
    ntsk_path = root / "ntsk"
    if node_path not in binaries or host_path not in binaries or ntsk_path not in binaries:
        raise SystemExit("Expected node, nostreka-ai and ntsk Mach-O executables in archive")

    run("lipo", str(node_path), "-verify_arch", "arm64")
    run("lipo", str(host_path), "-verify_arch", "arm64")
    run("lipo", str(ntsk_path), "-verify_arch", "arm64")

    node_entitlements = work / "node.entitlements.plist"
    node_entitlements.write_bytes(
        plistlib.dumps({
            "com.apple.security.cs.allow-jit": True,
            "com.apple.security.cs.allow-unsigned-executable-memory": True,
            # Seszat installs tools with native addons, such as serve-sim, that our team did not sign.
            "com.apple.security.cs.disable-library-validation": True,
        })
    )

    for binary in binaries:
        cmd = [
            "codesign",
            "--force",
            "--sign",
            identity,
            "--keychain",
            str(keychain),
            "--timestamp",
            "--options",
            "runtime",
        ]
        if binary == node_path:
            cmd.extend(["--entitlements", str(node_entitlements)])
        # Signing the bundle signs its executable and seals Info.plist.
        target = root / APP if binary == host_path else binary
        cmd.append(str(target))
        run(*cmd)
        run("codesign", "--verify", "--strict", "--verbose=2", str(target))

        info = subprocess.run(
            ["codesign", "-dvvv", str(binary)],
            check=True,
            capture_output=True,
            text=True,
        ).stderr
        if "Authority=Developer ID Application:" not in info or "Timestamp=" not in info:
            raise SystemExit(f"Unexpected codesign metadata for {binary}:\n{info}")

        ent = subprocess.run(
            ["codesign", "-d", "--entitlements", "-", "--xml", str(binary)],
            capture_output=True,
            text=True,
        )
        if "com.apple.security.get-task-allow" in (ent.stdout + ent.stderr):
            raise SystemExit(f"Disallowed get-task-allow entitlement on {binary}")

    print(f"Signed and verified {len(binaries)} Mach-O binaries.", flush=True)


def notarize_binaries(
    root: Path,
    binaries: list[Path],
    work: Path,
    notary_key: Path,
    notary_key_id: str,
    notary_issuer_id: str,
) -> None:
    stage = work / "notarize" / "nostreka-ai"
    shutil.copytree(root / APP, stage / APP)
    for binary in binaries:
        rel = binary.relative_to(root)
        if rel.parts[0] == APP:
            continue
        dest = stage / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(binary, dest)

    zip_path = work / "nostreka-ai-notarize.zip"
    run("ditto", "-c", "-k", "--keepParent", str(stage), str(zip_path))

    submit_out = subprocess.check_output(
        [
            "xcrun",
            "notarytool",
            "submit",
            str(zip_path),
            "--key",
            str(notary_key),
            "--key-id",
            notary_key_id,
            "--issuer",
            notary_issuer_id,
            "--wait",
            "--output-format",
            "json",
        ],
        text=True,
    )
    result = json.loads(submit_out)
    submission_id = result.get("id", "")
    status = result.get("status", "")
    print(f"Notarization submission {submission_id}: {status}", flush=True)
    if status != "Accepted":
        if submission_id:
            log = subprocess.run(
                [
                    "xcrun",
                    "notarytool",
                    "log",
                    submission_id,
                    "--key",
                    str(notary_key),
                    "--key-id",
                    notary_key_id,
                    "--issuer",
                    notary_issuer_id,
                ],
                capture_output=True,
                text=True,
            )
            sys.stderr.write(log.stdout + log.stderr + "\n")
        raise SystemExit(f"Apple notarization failed with status: {status}")


def smoke_test_quarantined(archive: Path, work: Path) -> None:
    verify_dir = work / "verify"
    verify_dir.mkdir(mode=0o700)
    root = extract_tar_gz(archive, verify_dir)
    binaries = find_macho_binaries(root)
    for binary in binaries:
        run("codesign", "--verify", "--strict", str(binary))

    # Simulate browser download quarantine (identical to Nostreka.app LSFileQuarantineEnabled).
    run("xattr", "-r", "-w", "com.apple.quarantine", "0081;69443e00;Nostreka;", str(root))

    # Allow brief CloudKit ticket propagation after Accepted.
    for target in (root / APP, root / "node"):
        deadline = time.monotonic() + 45
        last_out = ""
        while True:
            proc = subprocess.run(
                ["spctl", "-a", "-vvv", "-t", "install", str(target)],
                capture_output=True,
                text=True,
            )
            last_out = proc.stdout + proc.stderr
            if proc.returncode == 0 and "Notarized Developer ID" in last_out:
                print(f"Gatekeeper accepted {target.name}: Notarized Developer ID", flush=True)
                break
            if time.monotonic() >= deadline:
                raise SystemExit(f"Gatekeeper assessment failed for {target}:\n{last_out}")
            time.sleep(3)

    env = os.environ.copy()
    home = work / "smoke-home"
    host_home = home / "host"
    host_home.mkdir(parents=True, mode=0o700)
    env["HOME"] = str(home)
    env["NOSTREKA_HOME"] = str(host_home)

    run(str(root / "nostreka-ai"), "--help", cwd=str(root), env=env, stdout=subprocess.DEVNULL)
    run(str(root / "ntsk"), "--version", cwd=str(root), env=env)
    run(str(root / "seszat"), "--version", cwd=str(root), env=env)

    addon_check = r"""
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import "@seszat/contracts";
import { createSeszatClient } from "@seszat/sdk";
if (typeof createSeszatClient !== "function") throw new Error("Missing createSeszatClient");
const require = createRequire(import.meta.url);
const root = process.cwd();
const machoPaths = JSON.parse(process.env.NOSTREKA_VERIFY_MACHO_JSON || "[]");
for (const rel of machoPaths) {
  if (rel.endsWith(".node")) {
    require(path.join(root, rel));
  }
}
if (fs.existsSync(path.join(root, "node_modules/koffi"))) {
  const koffi = require("koffi");
  for (const rel of machoPaths) {
    if (rel.endsWith(".dylib")) {
      koffi.load(path.join(root, rel));
    }
  }
}
if (fs.existsSync(path.join(root, "node_modules/node-pty"))) {
  const pty = require("node-pty");
  await new Promise((resolve, reject) => {
    const proc = pty.spawn("/bin/echo", ["nostreka-pty-ok"], { cols: 80, rows: 24 });
    let out = "";
    proc.onData(chunk => { out += chunk; });
    proc.onExit(({ exitCode }) => {
      if (exitCode !== 0 || !out.includes("nostreka-pty-ok")) {
        reject(new Error(`Unexpected pty output (code=${exitCode}): ${out}`));
      } else {
        resolve();
      }
    });
  });
}
console.log("All signed native addons and quarantined executables verified.");
"""
    env["NOSTREKA_VERIFY_MACHO_JSON"] = json.dumps([str(b.relative_to(root)) for b in binaries])
    run(str(root / "node"), "--input-type=module", "-e", addon_check, cwd=str(root), env=env)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path, help="Path to nostreka-ai-darwin-arm64.tar.gz")
    parser.add_argument("--p12", type=Path, required=True)
    parser.add_argument("--p12-password-file", type=Path, required=True)
    parser.add_argument("--notary-key", type=Path, required=True)
    parser.add_argument("--notary-key-id", required=True)
    parser.add_argument("--notary-issuer-id-file", type=Path, required=True)
    args = parser.parse_args()

    if sys.platform != "darwin":
        raise SystemExit("sign-ai-macos.py must run on macOS")
    archive = args.archive.resolve()
    if not archive.is_file():
        raise SystemExit(f"Archive not found: {archive}")
    if not re.fullmatch(r"[A-Z0-9]{10}", args.notary_key_id):
        raise SystemExit("Malformed --notary-key-id")

    p12_password = args.p12_password_file.read_text(encoding="utf-8").strip("\r\n")
    notary_issuer_id = args.notary_issuer_id_file.read_text(encoding="utf-8").strip()
    if not p12_password:
        raise SystemExit("Empty PKCS#12 password file")
    if not re.fullmatch(r"[0-9a-fA-F-]{36}", notary_issuer_id):
        raise SystemExit("Malformed notary issuer ID")

    os.umask(0o077)
    work = Path(tempfile.mkdtemp(prefix="nostreka-ai-sign-"))
    os.chmod(work, 0o700)
    keychain = None
    original_keychains = None
    try:
        keychain, original_keychains, identity = setup_temp_keychain(work, args.p12, p12_password)
        extract_dir = work / "extracted"
        extract_dir.mkdir(mode=0o700)
        root = extract_tar_gz(archive, extract_dir)
        binaries = find_macho_binaries(root)
        sign_binaries(root, binaries, identity, keychain, work)
        notarize_binaries(root, binaries, work, args.notary_key, args.notary_key_id, notary_issuer_id)
        pack_tar_gz(root, archive)
        digest = sha256_file(archive)
        sha_file = archive.with_name(archive.name + ".sha256")
        sha_file.write_text(f"{digest}  {archive.name}\n", encoding="utf-8")
        print(f"Repacked {archive.name}: {digest}", flush=True)
        smoke_test_quarantined(archive, work)
    finally:
        if original_keychains is not None:
            subprocess.run(
                ["security", "list-keychains", "-d", "user", "-s", *original_keychains],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        if keychain is not None:
            subprocess.run(
                ["security", "delete-keychain", str(keychain)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()

# SPDX-License-Identifier: MPL-2.0
"""Run package.sh with the release signing keys, which exist only while it runs.

NOSTREKA_SECRET_COMMAND prints one secret for the reference given as its last argument. The other
variables hold those references: NOSTREKA_MAR_KEY (base64 PEM key) and, on macOS,
NOSTREKA_MAC_CERTIFICATE (base64 PKCS#12), NOSTREKA_MAC_CERTIFICATE_PASSWORD, NOSTREKA_NOTARY_KEY,
NOSTREKA_NOTARY_KEY_ID and NOSTREKA_NOTARY_ISSUER.
"""

import base64
import os
from pathlib import Path
import re
import secrets
import shlex
import signal
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent
NICKNAME = "browser-updates"


def run(*args, data=None):
    """Run a command quietly. Its arguments and output may be sensitive, so name only the program."""
    result = subprocess.run(list(map(str, args)), input=data, capture_output=True)
    if result.returncode:
        raise SystemExit(f"{Path(args[0]).name} {args[1]} failed with status {result.returncode}")
    return result.stdout


def secret(name):
    if not os.getenv(name):
        raise SystemExit(f"Set {name}")
    command = [*shlex.split(os.environ["NOSTREKA_SECRET_COMMAND"]), os.environ[name]]
    result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if result.returncode or not result.stdout:
        raise SystemExit(f"Could not read the secret named by {name}")
    return result.stdout


def mar_database(work):
    database = work / "nss"
    database.mkdir()
    key, public, bundle, password = (work / name for name in ("mar.pem", "public.pem", "mar.p12", "mar.pass"))
    key.write_bytes(base64.b64decode(secret("NOSTREKA_MAR_KEY")))
    password.write_text(secrets.token_hex(24) + "\n")
    run("openssl", "x509", "-inform", "der", "-in", os.environ["NOSTREKA_UPDATE_CERT"], "-out", public)
    run("openssl", "pkcs12", "-export", "-name", NICKNAME, "-inkey", key, "-in", public,
        "-out", bundle, "-passout", f"file:{password}")
    run("certutil", "-N", "-d", f"sql:{database}", "--empty-password")
    run("pk12util", "-i", bundle, "-d", f"sql:{database}", "-w", password, "-K", "")
    for path in (key, public, bundle, password):
        path.unlink()
    return {"NOSTREKA_MAR_DATABASE": str(database), "NOSTREKA_MAR_NICKNAME": NICKNAME}


def mac_keychain(work, keychain, release=True):
    password = secrets.token_hex(24)
    certificate, notary_key = work / "developer-id.p12", work / "notary.p8"
    certificate.write_bytes(base64.b64decode(secret("NOSTREKA_MAC_CERTIFICATE")))
    certificate_password = secret("NOSTREKA_MAC_CERTIFICATE_PASSWORD").decode().strip()
    if re.search(r'["\\\r\n]', certificate_password):
        raise SystemExit("The certificate password contains a character that security cannot quote")
    # Interactive mode keeps the passwords out of the process list.
    commands = f"""create-keychain -p {password} "{keychain}"
unlock-keychain -p {password} "{keychain}"
set-keychain-settings "{keychain}"
import "{certificate}" -f pkcs12 -k "{keychain}" -P "{certificate_password}" -x -T /usr/bin/codesign
set-key-partition-list -S apple-tool:,apple:,codesign: -s -k {password} "{keychain}"
"""
    run("security", "-i", data=commands.encode())
    certificate.unlink()
    found = run("security", "find-identity", "-v", "-p", "codesigning", keychain).decode()
    if release:
        identities = re.findall(r'([0-9A-F]{40}) "Developer ID Application: ', found)
        if len(identities) != 1:
            raise SystemExit("Expected one Developer ID Application identity in the release certificate")
        notary_key.write_bytes(secret("NOSTREKA_NOTARY_KEY"))
        run("xcrun", "notarytool", "store-credentials", "nostreka-release", "--key", notary_key,
            "--key-id", secret("NOSTREKA_NOTARY_KEY_ID").decode().strip(),
            "--issuer", secret("NOSTREKA_NOTARY_ISSUER").decode().strip(), "--keychain", keychain)
        notary_key.unlink()
        return {"NOSTREKA_MAC_IDENTITY": identities[0], "NOSTREKA_MAC_KEYCHAIN": str(keychain),
                "NOSTREKA_NOTARY_PROFILE": "nostreka-release"}
    requested = os.getenv("NOSTREKA_MAC_IDENTITY", "")
    pairs = re.findall(r'([0-9A-F]{40}) "([^"]+)"', found)
    identities = ([fp for fp, label in pairs if requested in (label, fp) or requested.upper() == fp]
                  if requested else [fp for fp, _ in pairs])
    if len(identities) != 1:
        raise SystemExit("Expected one valid codesigning identity in NOSTREKA_MAC_CERTIFICATE")
    return {"NOSTREKA_MAC_IDENTITY": identities[0], "NOSTREKA_MAC_KEYCHAIN": str(keychain)}


def main(mode):
    os.umask(0o077)
    # Without this, a dropped SSH connection would skip the cleanup below.
    for number in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(number, lambda *_: sys.exit("Interrupted"))
    mac = sys.platform == "darwin"
    with tempfile.TemporaryDirectory(prefix="nostreka-release-", dir=None if mac else "/dev/shm") as tmp:
        work = Path(tmp).resolve()
        keychain = work / "release.keychain-db"
        environment = dict(os.environ)
        try:
            if mode in ("--release", "--channel"):
                environment.update(mar_database(work))
            if mac:
                if mode in ("--release", "--installer"):
                    environment.update(mac_keychain(work, keychain, release=True))
                elif os.getenv("NOSTREKA_MAC_CERTIFICATE"):
                    environment.update(mac_keychain(work, keychain, release=False))
            os.umask(0o022)
            package_mode = "--mar" if mode == "--channel" else mode
            result = subprocess.run([ROOT / "package.sh", package_mode], cwd=ROOT, env=environment)
        finally:
            if keychain.exists():
                run("security", "delete-keychain", keychain)
    return result.returncode


if __name__ == "__main__":
    if sys.argv[1:] not in (["--release"], ["--installer"], ["--channel"]):
        raise SystemExit("Usage: sign-release.py --release|--installer|--channel")
    raise SystemExit(main(sys.argv[1]))

# SPDX-License-Identifier: MPL-2.0
"""Sign inside out and seal the same app for the full update and, later, the disk image."""

import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys


def run(*args):
    subprocess.run(args, check=True)


def signing_identity(name, keychain, developer_only=True):
    identities = subprocess.check_output(
        ["security", "find-identity", "-v", "-p", "codesigning", *keychain], text=True
    )
    pattern = (r'([0-9A-F]{40}) "(Developer ID Application: [^"]+)"' if developer_only
               else r'([0-9A-F]{40}) "([^"]+)"')
    matches = [fingerprint for fingerprint, label in re.findall(pattern, identities)
               if name == label or name.upper() == fingerprint]
    if len(matches) != 1:
        kind = "Developer ID Application" if developer_only else "codesigning"
        raise SystemExit(f"Select one valid {kind} identity with NOSTREKA_MAC_IDENTITY")
    return matches[0]


def notarize(upload, target, credentials):
    result = subprocess.check_output([
        "xcrun", "notarytool", "submit", upload, *credentials, "--wait", "--output-format", "json",
    ])
    if json.loads(result)["status"] != "Accepted":
        raise SystemExit(f"Notarization failed for {target.name}")
    run("xcrun", "stapler", "staple", target)
    run("xcrun", "stapler", "validate", target)


def signing_targets(app):
    # Sign bundle executables once, as part of their enclosing .app or .framework.
    bundles = [app]
    binaries = []
    for path in app.rglob("*"):
        if path.is_symlink():
            raise SystemExit(f"Unexpected link in the packaged application: {path}")
        if path.is_dir():
            if path.suffix in (".app", ".framework", ".xpc"):
                bundles.append(path)
            continue
        with path.open("rb") as stream:
            magic = stream.read(4).hex()
        # Mach-O and universal binaries, including libraries without an extension.
        if magic in ("cffaedfe", "cefaedfe", "cafebabe", "cafebabf"):
            binaries.append(path)
    executables = set()
    for bundle in bundles:
        if bundle.suffix == ".framework":
            executables.add(bundle / bundle.stem)
        else:
            info = plistlib.loads((bundle / "Contents/Info.plist").read_bytes())
            executables.add(bundle / "Contents/MacOS" / info["CFBundleExecutable"])
    yield from (path for path in binaries if path not in executables)
    yield from sorted(bundles, key=lambda path: len(path.parts), reverse=True)


def validated_keychain():
    keychain = os.getenv("NOSTREKA_MAC_KEYCHAIN")
    if keychain and not (Path(keychain).is_absolute() and Path(keychain).is_file()):
        raise SystemExit("NOSTREKA_MAC_KEYCHAIN must point to an existing absolute path")
    if keychain:
        # Notarization can outlast an auto-lock timeout, and the next signature then fails
        # with errSecInternalComponent. A locked keychain fails here too.
        settings = subprocess.run(["security", "show-keychain-info", keychain],
                                  capture_output=True, text=True)
        if settings.returncode or "no-timeout" not in settings.stderr:
            raise SystemExit("NOSTREKA_MAC_KEYCHAIN must be unlocked and must not lock automatically: "
                             "run security set-keychain-settings on it first")
    return keychain


def signing_setup(release):
    """Return the codesign command, notarytool credentials, and whether a named identity is used."""
    signing = ["codesign", "--force", "--sign"]
    requested = os.getenv("NOSTREKA_MAC_IDENTITY", "")
    if not release and not requested:
        return [*signing, "-", "--timestamp=none"], None, False
    keychain = validated_keychain()
    identity = signing_identity(requested, [keychain] if keychain else [], developer_only=release)
    timestamp = "--timestamp" if (release or os.getenv("NOSTREKA_MAC_TIMESTAMP") == "1") else "--timestamp=none"
    signing.extend([identity, timestamp])
    credentials = None
    if release:
        profile = os.getenv("NOSTREKA_NOTARY_PROFILE")
        if not profile:
            raise SystemExit("Set NOSTREKA_NOTARY_PROFILE to the notarytool keychain profile")
        credentials = ["--keychain-profile", profile]
    if keychain:
        signing.extend(["--keychain", keychain])
        if credentials:
            credentials.extend(["--keychain", keychain])
    return signing, credentials, True


def seal_app(engine, app, work, release):
    signing, credentials, signed = signing_setup(release)
    options = []
    entitlements = {}
    if signed:
        run("lipo", app / "Contents/MacOS/nostreka", "-verify_arch", "arm64")
        run("lipo", app / "Contents/Resources/nostreka-client/node", "-verify_arch", "arm64")
        run("lipo", app / "Contents/Resources/nostreka-client/nostreka-install", "-verify_arch", "arm64")
        options = ["--options", "runtime"]
        production = engine / "security/mac/hardenedruntime/production"
        # Match Gecko’s production-without-restricted configuration.
        browser = plistlib.loads((production / "firefox.browser.xml").read_bytes())
        del browser["com.apple.application-identifier"]
        del browser["com.apple.developer.web-browser.public-key-credential"]
        browser_file = work / "browser.plist"
        browser_file.write_bytes(plistlib.dumps(browser))
        entitlements = {
            app: browser_file,
            app / "Contents/Resources/nostreka-client/node": production / "plugin-container.xml",
        }
        for helper in ("plugin-container", "media-plugin-helper", "security-module-helper"):
            entitlements[app / f"Contents/MacOS/{helper}.app"] = production / f"{helper}.xml"

    for target in signing_targets(app):
        rights = ["--entitlements", entitlements[target]] if target in entitlements else []
        run(*signing, *options, *rights, target)
        if signed:
            run("codesign", "--verify", "--strict", target)
            details = subprocess.check_output(["codesign", "-dv", "--verbose=4", target],
                                              stderr=subprocess.STDOUT, text=True)
            if release:
                required = ("Authority=Developer ID Application:", "Timestamp=", "(runtime)")
            else:
                required = ("(runtime)",)
            if not all(token in details for token in required):
                raise SystemExit(f"Missing expected signing attributes on {target.name}")
    run("codesign", "--verify", "--deep", "--strict", app)
    if release:
        upload = work / "app.zip"
        run("ditto", "-c", "-k", "--keepParent", app, upload)
        notarize(upload, app, credentials)
        run("spctl", "--assess", "--type", "execute", app)


def disk_image(app, dmg, release):
    signing, credentials, signed = signing_setup(release)
    applications = app.parent / "Applications"
    if not applications.is_symlink():
        applications.symlink_to("/Applications")
    run("hdiutil", "create", "-quiet", "-ov", "-volname", "Nostreka", "-srcfolder", app.parent, "-format", "UDZO", dmg)
    if release:
        run(*signing, dmg)
        notarize(dmg, dmg, credentials)
        run("codesign", "--verify", "--strict", dmg)
        run("spctl", "--assess", "--type", "open", "--context", "context:primary-signature", dmg)
    elif signed:
        run(*signing, dmg)
        run("codesign", "--verify", "--strict", dmg)
    run("hdiutil", "verify", "-quiet", dmg)


if __name__ == "__main__":
    command, *paths, mode = sys.argv[1:]
    {"app": seal_app, "dmg": disk_image}[command](*map(Path, paths), mode == "--release")

# SPDX-License-Identifier: MPL-2.0
"""Verify the settings compiled into the staged installation before signing."""

import os
from pathlib import Path
import sys
from zipfile import ZipFile

from manifest import update_channel, update_settings

image, certificate = map(Path, sys.argv[1:])
channel = update_channel()
if (image / "Contents").is_dir():
    contents = image / "Contents"
    update_settings(contents / "Resources", "Darwin_aarch64-gcc3")
    helper = contents / "MacOS/updater.app/Contents"
    updater = helper / "MacOS/org.mozilla.updater"
    settings = helper / "Frameworks/UpdateSettings.framework/UpdateSettings"
    prefs = contents / "Frameworks/ChannelPrefs.framework/ChannelPrefs"
    marker = f"{channel}\0".encode("ascii")
    channel_ok = all(marker in path.read_bytes() for path in (settings, prefs))
else:
    update_settings(image, "Linux_x86_64-gcc3")
    updater = image / "updater"
    settings = image / "update-settings.ini"
    prefs = image / "defaults/pref/channel-prefs.js"
    channel_ok = (
        f"ACCEPTED_MAR_CHANNEL_IDS={channel}" in settings.read_text().splitlines()
        and f'pref("app.update.channel", "{channel}");' in prefs.read_text().splitlines()
    )

resources = image / "Contents/Resources" if (image / "Contents").is_dir() else image
with ZipFile(resources / "omni.ja") as archive:
    if b"pl" not in archive.read("res/multilocale.txt").strip().split(b","):
        raise SystemExit("The staged application has no Polish texts")
expected_interval = 3600 if channel == "nostreka" else 300
with ZipFile(resources / "browser/omni.ja") as archive:
    branding = archive.read("defaults/preferences/firefox-branding.js").decode("utf-8").splitlines()
if f'pref("app.update.interval", {expected_interval});' not in branding:
    raise SystemExit(
        f"Expected app.update.interval={expected_interval} in browser/omni.ja for channel {channel}"
    )
if not channel_ok:
    raise SystemExit(f"The staged application is not on the {channel} update channel")
der = certificate.read_bytes()
if os.getenv("NOSTREKA_UPDATE_CERT") and Path(os.environ["NOSTREKA_UPDATE_CERT"]).read_bytes() != der:
    raise SystemExit("The build certificate differs from NOSTREKA_UPDATE_CERT")
if not der or der not in updater.read_bytes():
    raise SystemExit("Rebuild the browser with the intended update certificate")

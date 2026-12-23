# SPDX-License-Identifier: MPL-2.0
"""Verify the settings compiled into the staged installation before signing."""

import os
from pathlib import Path
import sys
from zipfile import ZipFile

from manifest import update_settings

image, certificate = map(Path, sys.argv[1:])
if (image / "Contents").is_dir():
    contents = image / "Contents"
    update_settings(contents / "Resources", "Darwin_aarch64-gcc3")
    helper = contents / "MacOS/updater.app/Contents"
    updater = helper / "MacOS/org.mozilla.updater"
    settings = helper / "Frameworks/UpdateSettings.framework/UpdateSettings"
    prefs = contents / "Frameworks/ChannelPrefs.framework/ChannelPrefs"
    channel_ok = all(b"nostreka\0" in path.read_bytes() for path in (settings, prefs))
else:
    update_settings(image, "Linux_x86_64-gcc3")
    updater = image / "updater"
    settings = image / "update-settings.ini"
    prefs = image / "defaults/pref/channel-prefs.js"
    channel_ok = (
        "ACCEPTED_MAR_CHANNEL_IDS=nostreka" in settings.read_text().splitlines()
        and 'pref("app.update.channel", "nostreka");' in prefs.read_text().splitlines()
    )

with ZipFile((image / "Contents/Resources" if (image / "Contents").is_dir() else image) / "omni.ja") as archive:
    if b"pl" not in archive.read("res/multilocale.txt").strip().split(b","):
        raise SystemExit("The staged application has no Polish texts")
if not channel_ok:
    raise SystemExit("The staged application is not on the Nostreka update channel")
der = certificate.read_bytes()
if os.getenv("NOSTREKA_UPDATE_CERT") and Path(os.environ["NOSTREKA_UPDATE_CERT"]).read_bytes() != der:
    raise SystemExit("The build certificate differs from NOSTREKA_UPDATE_CERT")
if not der or der not in updater.read_bytes():
    raise SystemExit("Rebuild the browser with the intended update certificate")

# SPDX-License-Identifier: MPL-2.0
"""Verify the settings compiled into the staged installation before signing."""

from pathlib import Path
import sys

image, certificate = map(Path, sys.argv[1:])
if (image / "Contents").is_dir():
    contents = image / "Contents"
    helper = contents / "MacOS/updater.app/Contents"
    updater = helper / "MacOS/org.mozilla.updater"
    settings = helper / "Frameworks/UpdateSettings.framework/UpdateSettings"
    prefs = contents / "Frameworks/ChannelPrefs.framework/ChannelPrefs"
    channel_ok = all(b"nostreka\0" in path.read_bytes() for path in (settings, prefs))
else:
    updater = image / "updater"
    settings = image / "update-settings.ini"
    prefs = image / "defaults/pref/channel-prefs.js"
    channel_ok = (
        "ACCEPTED_MAR_CHANNEL_IDS=nostreka" in settings.read_text().splitlines()
        and 'pref("app.update.channel", "nostreka");' in prefs.read_text().splitlines()
    )

if not channel_ok:
    raise SystemExit("The staged application is not on the Nostreka update channel")
der = certificate.read_bytes()
if not der or der not in updater.read_bytes():
    raise SystemExit("Rebuild the browser with the intended update certificate")

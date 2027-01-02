# SPDX-License-Identifier: MPL-2.0
"""Check a signed complete update against the installer image and write its feed."""

import configparser
from datetime import datetime
import hashlib
import json
import lzma
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from urllib.parse import urlsplit


def update_channel():
    channel = os.getenv("NOSTREKA_UPDATE_CHANNEL") or "nostreka"
    if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", channel) or channel == "default":
        raise SystemExit("Invalid NOSTREKA_UPDATE_CHANNEL")
    return channel


def update_settings(resources, target):
    config = configparser.ConfigParser(interpolation=None)
    config.read(resources / "application.ini")
    version = config["App"]["Version"]
    build = config["App"]["BuildID"]
    if not re.fullmatch(r"[0-9a-z.]+", version) or not re.fullmatch(r"[0-9]{14}", build):
        raise SystemExit("Invalid browser version or build ID")
    datetime.strptime(build, "%Y%m%d%H%M%S")
    if os.getenv("MOZ_BUILD_DATE", build) != build:
        raise SystemExit("Browser build ID differs from MOZ_BUILD_DATE")
    if os.getenv("NOSTREKA_REVISION") and config["App"]["SourceStamp"] != os.environ["NOSTREKA_REVISION"]:
        raise SystemExit("Browser source stamp differs from NOSTREKA_REVISION")

    channel = update_channel()
    url = config["AppUpdate"]["URL"]
    suffix = "/updates/browser/%BUILD_TARGET%/%CHANNEL%/update.xml"
    feed = os.getenv("NOSTREKA_UPDATE_BASE_URL", url.removesuffix(suffix))
    if url != feed.removesuffix("/") + suffix:
        raise SystemExit("Rebuild the browser with the intended update base URL")
    directory = f"{feed.removesuffix('/')}/updates/browser/{target}/{channel}"
    base = os.getenv("NOSTREKA_MAR_BASE_URL", directory)
    for origin in (feed, base):
        location = urlsplit(origin)
        if (
            not re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]{1,5})?(?:/[a-zA-Z0-9._~+-]+)*/?", origin)
            or location.port == 0 or location.hostname == "updates.invalid"
            or any(not part or part.startswith("-") or part.endswith("-") for part in location.hostname.split("."))
            or any(part in (".", "..") for part in location.path.split("/"))
        ):
            raise SystemExit("Expected an HTTPS directory without credentials, query or fragment")
    return version, build, config["Gecko"]["MaxVersion"], base, channel


def verify_contents(image, archive):
    mar = os.environ["MAR"]
    listing = subprocess.check_output([mar, "-t", archive], text=True)
    entries = [line.split("\t", 2)[2] for line in listing.splitlines()[1:]]
    expected = set()
    for path in image.rglob("*"):
        if path.is_symlink():
            raise SystemExit(f"The updater cannot recreate a symlink: {path}")
        if path.is_file():
            expected.add(str(path.relative_to(image)))
    if sorted(entries) != sorted([*expected, "updatev3.manifest"]):
        raise SystemExit("The signed MAR does not contain the complete installation")

    with tempfile.TemporaryDirectory(dir=archive.parent) as tmp:
        subprocess.run([mar, "-C", tmp, "-x", archive.resolve()], check=True)
        with lzma.open(Path(tmp, "updatev3.manifest"), "rt", encoding="utf-8") as stream:
            instructions = stream.read().splitlines()
        additions = [line.split('"')[-2] for line in instructions if line.startswith("add")]
        if instructions[0] != 'type "complete"' or sorted(additions) != sorted(expected):
            raise SystemExit("Incomplete MAR installation instructions")
        for name in expected:
            source, packed = image / name, Path(tmp, name)
            if os.access(source, os.X_OK) != os.access(packed, os.X_OK):
                raise SystemExit(f"MAR executable mode mismatch: {name}")
            with source.open("rb") as original, lzma.open(packed) as payload:
                for chunk in iter(lambda: original.read(1024 * 1024), b""):
                    if payload.read(len(chunk)) != chunk:
                        raise SystemExit(f"MAR content mismatch: {name}")
                if payload.read(1):
                    raise SystemExit(f"Extra data in MAR entry: {name}")


def write_update(image, resources, target, archive, out):
    version, build, gecko, base, channel = update_settings(resources, target)
    platform = {"Linux_x86_64-gcc3": "linux-x64", "Darwin_aarch64-gcc3": "darwin-arm64"}[target]
    path = Path("updates", "browser", target, channel)
    verify_contents(image, archive)
    digest = hashlib.sha512()
    checksum = hashlib.sha256()
    with archive.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
            checksum.update(chunk)
    filename = f"nostreka-{version}-{build}-{platform}-{digest.hexdigest()[:12]}.mar"
    changes_through = None
    changes_file = resources / "nostreka-client" / "changes.json"
    if changes_file.is_file():
        value = json.loads(changes_file.read_text(encoding="utf-8")).get("through")
        if isinstance(value, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
            changes_through = value
    root = ET.Element("updates")
    update_attrs = {
        "type": "minor", "appVersion": version, "displayVersion": version,
        "platformVersion": gecko, "buildID": build,
    }
    if changes_through:
        update_attrs["changesThrough"] = changes_through
    update = ET.SubElement(root, "update", **update_attrs)
    ET.SubElement(
        update, "patch", type="complete", URL=f"{base.rstrip('/')}/{filename}",
        hashFunction="sha512", hashValue=digest.hexdigest(), size=str(archive.stat().st_size),
    )
    manifest = archive.with_name("update.xml")
    ET.indent(root)
    ET.ElementTree(root).write(manifest, encoding="utf-8", xml_declaration=True)
    destination = out / path
    destination.mkdir(parents=True, exist_ok=True)
    archive.replace(destination / filename)
    (destination / (filename + ".sha256")).write_text(f"{checksum.hexdigest()}  {filename}\n")
    manifest.replace(destination / "update.xml")
    print(f"Built {destination / filename} and update.xml")


if __name__ == "__main__":
    _, image, resources, target, archive, out = sys.argv
    write_update(Path(image), Path(resources), target, Path(archive), Path(out))

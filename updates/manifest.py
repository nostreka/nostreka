# SPDX-License-Identifier: MPL-2.0
"""Write the signed full update next to its channel manifest, without publishing it."""

import configparser
import hashlib
import os
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import urljoin, urlsplit


def write_update(image, resources, target, archive, out):
    config = configparser.ConfigParser(interpolation=None)
    config.read(resources / "application.ini")
    version = config["App"]["Version"]
    build = config["App"]["BuildID"]
    url = config["AppUpdate"]["URL"].replace("%BUILD_TARGET%", target)
    url = url.replace("%CHANNEL%", "nostreka")
    path = Path("updates", "browser", target, "nostreka")
    location = urlsplit(url)
    if (
        location.scheme != "https"
        or not location.hostname
        or location.hostname == "updates.invalid"
        or location.path != f"/{path}/update.xml"
        or not re.fullmatch(r"[0-9]{14}", build)
    ):
        raise SystemExit("Invalid Nostreka update endpoint or build ID")

    listing = subprocess.check_output([os.environ["MAR"], "-t", archive], text=True)
    entries = {line.split("\t", 2)[2] for line in listing.splitlines()[1:]}
    expected = set()
    for path_in_image in image.rglob("*"):
        if path_in_image.is_symlink():
            raise SystemExit(f"The updater cannot recreate a symlink: {path_in_image}")
        if path_in_image.is_file():
            expected.add(str(path_in_image.relative_to(image)))
    if entries != expected | {"updatev3.manifest"}:
        raise SystemExit("The signed MAR does not contain the complete installation")

    digest = hashlib.sha512()
    with archive.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    filename = f"nostreka-{version}-{build}-{digest.hexdigest()[:12]}.mar"
    root = ET.Element("updates")
    update = ET.SubElement(
        root, "update", type="minor", appVersion=version, displayVersion=version,
        platformVersion=config["Gecko"]["MaxVersion"], buildID=build,
    )
    ET.SubElement(
        update, "patch", type="complete", URL=urljoin(url, filename),
        hashFunction="sha512", hashValue=digest.hexdigest(), size=str(archive.stat().st_size),
    )
    manifest = archive.with_name("update.xml")
    ET.indent(root)
    ET.ElementTree(root).write(manifest, encoding="utf-8", xml_declaration=True)
    destination = out / path
    destination.mkdir(parents=True, exist_ok=True)
    archive.replace(destination / filename)
    manifest.replace(destination / "update.xml")
    print(f"Built {destination / filename} and update.xml")


if __name__ == "__main__":
    _, image, resources, target, archive, out = sys.argv
    write_update(Path(image), Path(resources), target, Path(archive), Path(out))

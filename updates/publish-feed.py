# SPDX-License-Identifier: MPL-2.0
"""Atomically publish a channel's signed MAR and update.xml into a static directory."""

import argparse
import os
from pathlib import Path
import re
import shutil
import tempfile
import xml.etree.ElementTree as ET


def parse_manifest(path):
    root = ET.parse(path).getroot()
    update = root.find("update")
    patch = root.find("./update/patch")
    if update is None or patch is None:
        raise SystemExit(f"Invalid update manifest: {path}")
    build_id = update.get("buildID", "")
    url = patch.get("URL", "")
    if not re.fullmatch(r"[0-9]{14}", build_id) or not url:
        raise SystemExit(f"Invalid buildID or patch URL in {path}")
    mar_name = url.rsplit("/", 1)[-1]
    if not mar_name.endswith(".mar") or "/" in mar_name:
        raise SystemExit(f"Unexpected MAR name in {path}: {mar_name}")
    return build_id, mar_name


def ensure_public_dir(path, stop_at=None):
    missing = []
    cur = path
    while not cur.exists():
        missing.append(cur)
        if cur == stop_at or cur.parent == cur:
            break
        cur = cur.parent
    path.mkdir(parents=True, exist_ok=True)
    for created in missing:
        os.chmod(created, 0o755)


def atomic_copy(src, dest):
    ensure_public_dir(dest.parent)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{dest.name}.", dir=dest.parent)
    tmp = Path(tmp_name)
    try:
        os.close(fd)
        shutil.copyfile(src, tmp)
        os.chmod(tmp, 0o644)
        tmp.replace(dest)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def publish(source_dir, dest_dir, keep=3):
    if keep < 1:
        raise SystemExit("keep must be >= 1")
    src_xml = source_dir / "update.xml"
    if not src_xml.is_file():
        raise SystemExit(f"Missing manifest: {src_xml}")
    new_build, mar_name = parse_manifest(src_xml)
    src_mar = source_dir / mar_name
    if not src_mar.is_file():
        raise SystemExit(f"Missing MAR archive referenced by manifest: {src_mar}")

    ensure_public_dir(dest_dir)
    existing_xml = dest_dir / "update.xml"
    if existing_xml.is_file():
        prev_build, _ = parse_manifest(existing_xml)
        if int(new_build) <= int(prev_build):
            raise SystemExit(f"Refusing buildID regression: {new_build} <= {prev_build}")

    atomic_copy(src_mar, dest_dir / mar_name)
    src_sha = source_dir / f"{mar_name}.sha256"
    if src_sha.is_file():
        atomic_copy(src_sha, dest_dir / f"{mar_name}.sha256")
    atomic_copy(src_xml, existing_xml)

    mars = sorted(dest_dir.glob("*.mar"), key=lambda p: p.stat().st_mtime, reverse=True)
    retained = {dest_dir / mar_name}
    for candidate in mars:
        if len(retained) >= keep:
            break
        retained.add(candidate)
    for old in mars:
        if old not in retained:
            old.unlink(missing_ok=True)
            (old.parent / f"{old.name}.sha256").unlink(missing_ok=True)
    print(f"Published {mar_name} (build {new_build}) to {dest_dir}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--keep", type=int, default=int(os.getenv("NOSTREKA_KEEP_MARS", "3")))
    args = parser.parse_args()
    publish(args.source, args.destination, keep=args.keep)

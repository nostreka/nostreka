# SPDX-License-Identifier: MPL-2.0
"""Package a browser or Nostreka AI revision with its upstream sources."""

import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent
BUILD = ROOT / "build"
LIBRARIES = {
    # Release source revision from the npm gitHead.
    "lamejs-1.2.7": (
        "shijinyu/lamejs/tar.gz/1fb0ef5fa177413107e2e107d054a9b994e3f79c",
        "af8f08f0ff9a13777f2ffff737b48e40019b53a4b21db270dd62e829574e2b83",
    ),
}


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def digest(path, algorithm="sha256"):
    value = hashlib.new(algorithm)
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


def build(ai):
    revision = git("rev-parse", "--verify", "HEAD")
    prefix = f"nostreka-ai-{revision}" if ai else f"nostreka-{revision}"
    timestamp = int(git("show", "-s", "--format=%ct", revision))
    inputs = Path(os.environ.get("SESZAT_INPUTS", ROOT / "upstream"))
    sums = inputs / "SHA256SUMS"
    pinned = git("show", revision + ":seszat/SHA256SUMS")
    if not sums.is_file() or sums.read_bytes() != (pinned + "\n").encode():
        raise SystemExit("Unexpected Seszat release manifest")
    viewer_hash, viewer_name = git("show", revision + ":client/remote-tabs.sha256").split()
    viewer = inputs / viewer_name
    if not viewer.is_file() or digest(viewer) != viewer_hash:
        raise SystemExit("Unexpected Remote Tabs source archive")
    sources = [sums, viewer]
    for line in pinned.splitlines():
        checksum, filename = line.split()
        archive = inputs / filename
        if not archive.is_file() or digest(archive) != checksum:
            raise SystemExit(f"Unexpected Seszat release archive {filename}")
        sources.append(archive)

    if ai:
        tasks_sums = inputs / "tasks" / "SHA256SUMS"
        tasks_pinned = git("show", revision + ":tasks/SHA256SUMS")
        if not tasks_sums.is_file() or tasks_sums.read_bytes() != (tasks_pinned + "\n").encode():
            raise SystemExit("Unexpected Tasks release manifest")
        tasks_source = None
        for line in tasks_pinned.splitlines():
            checksum, filename = line.split()
            if filename == "tasks-source.tar.gz":
                archive = inputs / "tasks" / filename
                if not archive.is_file() or digest(archive) != checksum:
                    raise SystemExit(f"Unexpected Tasks source archive {filename}")
                tasks_source = archive
        if tasks_source is None:
            raise SystemExit("Missing tasks-source.tar.gz in tasks/SHA256SUMS")
        sources.append(tasks_source)

    out = BUILD / "archives"
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        stage = Path(tmp)
        result = stage / f"{prefix}-source.tar"
        git("archive", "--prefix=" + prefix + "/", "-o", result, revision)
        if not ai:
            zen = git("show", revision + ":zen.rev")
            expected, name = git("show", revision + ":overlay/nostreka/firefox.sha512").split()
            browser = BUILD / f"zen-{zen}"
            firefox = browser / ".surfer/engine" / name
            if not firefox.is_file() or digest(firefox, "sha512") != expected:
                raise SystemExit(f"Build the browser first. Missing or incorrect {name}")
            archive = stage / f"zen-{zen}.tar.gz"
            icons = "src/browser/themes/shared/zen-icons"
            manifest = git("show", f"{revision}:overlay/{icons}/jar.inc.mn")
            if not manifest or "/nucleo/" in manifest or "/sf/" in manifest:
                raise SystemExit("Expected the replacement browser icon manifest")
            git("-C", browser, "archive", f"--prefix=zen-{zen}/", "-o", archive, zen,
                "--", ".", f":(exclude){icons}/nucleo/*.svg", f":(exclude){icons}/sf/*.svg")
            # Mozilla's Polish texts, from the clone build.sh made at the commit Zen pins.
            l10n = git("-C", browser, "show", zen + ":build/firefox-cache/l10n-last-commit-hash")
            polish = stage / f"firefox-l10n-pl-{l10n}.tar.gz"
            git("-C", BUILD / "firefox-l10n", "archive", "-o", polish, l10n, "pl")
            sources.extend([firefox, archive, polish])

        for library, (source, checksum) in LIBRARIES.items():
            archive = stage / f"{library}.tar.gz"
            with urlopen("https://codeload.github.com/" + source, timeout=60) as response:
                with archive.open("wb") as stream:
                    shutil.copyfileobj(response, stream)
            if digest(archive) != checksum:
                raise SystemExit(f"Unexpected source archive for {library}")
            sources.append(archive)

        with tarfile.open(result, "a") as package:
            for source in sources:
                entry = tarfile.TarInfo(f"{prefix}/upstream/{source.name}")
                entry.size = source.stat().st_size
                entry.mtime = timestamp
                with source.open("rb") as stream:
                    package.addfile(entry, stream)
        checksum = stage / (result.name + ".sha256")
        checksum.write_text(f"{digest(result)}  {result.name}\n")
        result.replace(out / result.name)
        checksum.replace(out / checksum.name)
        print(f"Built {out / result.name}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ai", action="store_true", help="Package Nostreka AI without Zen or Firefox")
    build(parser.parse_args().ai)

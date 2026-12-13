# SPDX-License-Identifier: MPL-2.0
"""Package one committed browser revision and its corresponding upstream sources."""

import hashlib
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent
BUILD = ROOT / "build"
LIBRARIES = {
    # Release source revisions from the npm gitHead and the heic-to build recipe.
    "lamejs-1.2.7": (
        "shijinyu/lamejs/tar.gz/1fb0ef5fa177413107e2e107d054a9b994e3f79c",
        "af8f08f0ff9a13777f2ffff737b48e40019b53a4b21db270dd62e829574e2b83",
    ),
    "heic-to-1.5.2": (
        "hoppergee/heic-to/tar.gz/f37af866f9aa6212ddc84b67a279c9f2386aba4f",
        "9d89de791cf8cc394637dcc74eb39319b9e3c5cff3271abbb4902916a94c785d",
    ),
    "libheif-1.22.2": (
        "strukturag/libheif/tar.gz/v1.22.2",
        "af30a8b32dfbc1dc86a7f0f55a53107dad35010a65ebf1feb468082e402b11e0",
    ),
    "libde265-1.0.16": (
        "strukturag/libde265/tar.gz/v1.0.16",
        "ed12c931759c1575848832f70db5071a001ac813db4e4f568ee08aef6e234d4e",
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


def build():
    revision = git("rev-parse", "--verify", "HEAD")
    prefix = f"nostreka-{revision}"
    timestamp = int(git("show", "-s", "--format=%ct", revision))
    zen = git("show", revision + ":zen.rev")
    t3 = git("show", revision + ":seszat/t3.rev")
    expected, name = git("show", revision + ":overlay/nostreka/firefox.sha512").split()
    browser = BUILD / f"zen-{zen}"
    firefox = browser / ".surfer/engine" / name
    if not firefox.is_file() or digest(firefox, "sha512") != expected:
        raise SystemExit(f"Build the browser first. Missing or incorrect {name}")

    out = BUILD / "archives"
    out.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        stage = Path(tmp)
        result = stage / f"{prefix}-source.tar"
        git("archive", "--prefix=" + prefix + "/", "-o", result, revision)
        sources = [firefox]
        for project, repo, commit in (("zen", browser, zen), ("t3", BUILD / "seszat", t3)):
            stem = f"{project}-{commit}"
            archive = stage / f"{stem}.tar.gz"
            git("-C", repo, "archive", "--prefix=" + stem + "/", "-o", archive, commit)
            sources.append(archive)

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
    build()

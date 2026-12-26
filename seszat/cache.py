# SPDX-License-Identifier: MPL-2.0
"""Coordinate local producers. Only verified inputs and packed outputs leave the checkout."""

from contextlib import contextmanager
import fcntl
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
LAB = ROOT / "build/packlab"
CACHE = Path(os.environ.get("NOSTREKA_BUILD_CACHE") or Path.home() / ".cache/nostreka/build").resolve()


def digest(path, algorithm="sha256"):
    value = hashlib.new(algorithm)
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


@contextmanager
def locked(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def release_dir(base, manifest):
    # Keep the original flat layout, including read-only input sets. Tasks filenames
    # do not contain a version, so never overwrite a different release in that layout.
    sums = base / "SHA256SUMS"
    pinned = base / "by-manifest" / hashlib.sha256(manifest).hexdigest()
    if pinned.is_dir() or (sums.is_file() and sums.read_bytes() != manifest):
        return pinned
    return base


def download(base, pins, url):
    manifest = pins.read_bytes()
    viewer = pins.name != "SHA256SUMS"
    with locked(base / f".{pins.name}.lock"):
        dest = base if viewer else release_dir(base, manifest)
        dest.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=dest) as tmp:
            for line in manifest.decode().splitlines():
                checksum, name = line.split()
                if Path(name).name != name:
                    raise SystemExit(f"Unexpected archive name {name}")
                archive = dest / name
                if archive.is_file() and digest(archive) == checksum:
                    continue
                part = Path(tmp) / name
                subprocess.run(["curl", "--fail", "--location", "--retry", "2", "-o", part,
                                url if viewer else f"{url}/{name}"], check=True)
                if digest(part) != checksum:
                    raise SystemExit(f"Unexpected checksum for {name}")
            # No partial downloads or manifest pointing at an incomplete set.
            for part in Path(tmp).iterdir():
                part.replace(dest / part.name)
            current = dest / "SHA256SUMS"
            if not viewer and (not current.is_file() or current.read_bytes() != manifest):
                sums = Path(tmp) / "SHA256SUMS"
                sums.write_bytes(manifest)
                sums.replace(current)


def prepare(engine, source):
    subprocess.run(["tar", "-xzf", source, "--strip-components=1"], cwd=engine, check=True)
    with (ROOT / "seszat/standalone.patch").open("rb") as patch:
        subprocess.run(["patch", "-p1", "-F", "0"], cwd=engine, stdin=patch, check=True)
    subprocess.run(["pnpm", "install", "--frozen-lockfile"], cwd=engine, check=True)


def packages(source, target, release, runtime):
    stamp = runtime / "engine.sha256"
    key = digest(stamp)
    dest = CACHE / "engine" / key
    names = [f"seszat-{package}-{release}.tgz" for package in ("contracts", "sdk", "server")]

    def checksums(folder):
        return "".join(f"{digest(folder / name)}  {name}\n" for name in names)

    def stage(folder):
        subprocess.run([sys.executable, ROOT / "seszat/stage.py", target, release, runtime, folder],
                       check=True)

    with locked(dest.with_suffix(".lock")):
        if (all((dest / name).is_file() and not (dest / name).is_symlink()
                for name in names + ["SHA256SUMS", "engine.sha256"]) and
                (dest / "engine.sha256").read_bytes() == stamp.read_bytes() and
                (dest / "SHA256SUMS").read_bytes() == checksums(dest).encode()):
            print(f"Reusing Seszat packages {key}")
            stage(dest)
            return

        with tempfile.TemporaryDirectory(dir=runtime.parent) as engine, \
                tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
            prepare(engine, source)
            subprocess.run(["pnpm", "build"], cwd=engine, check=True)
            subprocess.run(["pnpm", "run", "pack"], cwd=engine, check=True)
            ready = Path(tmp) / "packages"
            ready.mkdir()
            for name in names:
                shutil.copyfile(Path(engine) / "artifacts" / name, ready / name)
            subprocess.run(["gzip", "-t", *(ready / name for name in names)], check=True)
            stage(ready)
            current = subprocess.check_output(["bash", ROOT / "seszat/inputs.sh", "--engine"],
                                              env={**os.environ, "SESZAT_TARGET": target})
            if current != stamp.read_bytes():
                raise SystemExit("Engine inputs changed during the build")
            shutil.copyfile(stamp, ready / stamp.name)
            (ready / "SHA256SUMS").write_text(checksums(ready))
            if dest.exists():
                dest.rename(Path(tmp) / "invalid")
            ready.rename(dest)


def fetch_zen(checkout, revision):
    origin = "https://github.com/zen-browser/desktop.git"
    dest = CACHE / "zen" / revision

    def valid(repo):
        return (repo.is_dir() and
                subprocess.run(["git", "--git-dir", repo, "fsck", "--no-dangling", revision]).returncode == 0)

    with locked(dest.with_suffix(".lock")):
        if not valid(dest):
            with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
                repo = Path(tmp) / "repo"
                subprocess.run(["git", "init", "-q", "--bare", repo], check=True)
                subprocess.run(["git", "-C", repo, "fetch", "--no-tags", "--depth=1",
                                origin, f"{revision}:refs/heads/zen"], check=True)
                if not valid(repo):
                    raise SystemExit("Invalid Zen objects")
                if dest.exists():
                    dest.rename(Path(tmp) / "invalid")
                repo.rename(dest)
        # Never share a writable index, build tree or an alternates file with the cache.
        subprocess.run(["git", "-C", checkout, "fetch", "--no-tags", "--depth=1",
                        dest.as_uri(), revision], check=True)


if __name__ == "__main__":
    command, *args = sys.argv[1:]
    if command == "path":
        print(release_dir(Path(args[0]), Path(args[1]).read_bytes()).resolve())
    elif command == "download":
        download(Path(args[0]), Path(args[1]), args[2])
    elif command == "prepare":
        prepare(args[0], args[1])
    elif command == "packages":
        packages(args[0], args[1], args[2], Path(args[3]))
    elif command == "zen":
        fetch_zen(*args)
    else:
        raise SystemExit(f"Unknown command {command}")

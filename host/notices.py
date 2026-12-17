# SPDX-License-Identifier: MPL-2.0
"""Collect notices on the machine that compiled the host binaries."""

import json
from pathlib import Path
import re
import shutil
import subprocess
import sys


def output(*args):
    return subprocess.check_output(args, text=True).strip()


# Some crates are published without the license files of their repository.
# host/licenses/<dir>/SOURCE names the repository commit those files come from
# and the exact crate versions built from it. A crate is only covered when the
# commit recorded in its package matches, so any other version fails below.
vendored = {}
for source in sorted(Path(__file__).with_name("licenses").glob("*/SOURCE")):
    origin, *crates = source.read_text(encoding="utf-8").split("\n")
    for line in filter(None, crates):
        vendored[tuple(line.split())] = (origin, source.parent)

dest = Path(sys.argv[1]) / "rust-notices"
dest.mkdir(parents=True, exist_ok=True)
docs = Path(output("rustc", "--print", "sysroot")) / "share/doc/rust"
shutil.copy(docs / "COPYRIGHT-library.html", dest)
shutil.copytree(docs / "licenses", dest / "licenses", dirs_exist_ok=True)
target = output("rustc", "-vV").split("host: ")[1].splitlines()[0]
metadata = json.loads(output("cargo", "metadata", "--locked", "--format-version", "1",
                             "--filter-platform", target, "--manifest-path", "host/Cargo.toml"))
with (dest / "THIRD_PARTY_NOTICES").open("w", encoding="utf-8") as out:
    print(output("rustc", "-V"), target, file=out)
    print("For the standard library see COPYRIGHT-library.html and licenses/.", file=out)
    for crate in metadata["packages"]:
        if crate["id"] == metadata["resolve"]["root"]:
            continue
        root = Path(crate["manifest_path"]).parent
        # REUSE keeps one file per license under LICENSES/.
        files = sorted(p for p in root.rglob("*") if p.is_file() and (p.parent == root / "LICENSES" or
                       re.match(r"^(copy(right|ing)|licen[cs]e|notice|unlicense)", p.name, re.I)))
        heading = ""
        if not files and (crate["name"], crate["version"]) in vendored:
            origin, folder = vendored[crate["name"], crate["version"]]
            info = root / ".cargo_vcs_info.json"
            commit = json.loads(info.read_text(encoding="utf-8"))["git"]["sha1"] if info.is_file() else None
            if commit and origin.endswith("/" + commit):
                files, root, heading = sorted(p for p in folder.iterdir() if p.name != "SOURCE"), folder, origin
        if not files:
            raise SystemExit(f"Missing notices for {crate['name']}")
        print(f"\n=== {crate['name']} {crate['version']} | {crate['license']} ===", file=out)
        if heading:
            print(f"License files from {heading}", file=out)
        for path in files:
            print(f"\n--- {path.relative_to(root)} ---\n{path.read_text(encoding='utf-8').strip()}", file=out)

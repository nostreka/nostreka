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
        files = sorted(p for p in root.rglob("*") if p.is_file() and
                       re.match(r"^(copy(right|ing)|licen[cs]e|notice|unlicense)", p.name, re.I))
        if not files:
            raise SystemExit(f"Missing notices for {crate['name']}")
        print(f"\n=== {crate['name']} {crate['version']} | {crate['license']} ===", file=out)
        for path in files:
            print(f"\n--- {path.relative_to(root)} ---\n{path.read_text(encoding='utf-8').strip()}", file=out)

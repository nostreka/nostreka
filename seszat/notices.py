# SPDX-License-Identifier: MPL-2.0
"""Extend T3's web notices with the runtimes in this native host."""

import json
from pathlib import Path
import subprocess
import sys

node, output = map(Path, sys.argv[1:])
manifest = json.loads(output.read_text())
# Neither SDK is linked into the standalone host or staged beside it.
entries = [item for item in manifest["entries"] if not item["name"].startswith(
    ("@cursor/sdk", "@anthropic-ai/claude-agent-sdk")
)]


def notice(name, version, license_id, text, source):
    entries.append({
        "kind": "custom", "bundles": ["server"], "name": name, "version": version,
        "license": license_id, "noticeText": text, "sourceUrl": source,
    })


version = json.loads((node / "package.json").read_text())["version"]
notice("Node.js", version, "MIT and bundled licenses", (node / "LICENSE").read_text(),
       f"https://github.com/nodejs/node/tree/v{version}")

rust = subprocess.check_output(["rustc", "-vV"], text=True).splitlines()
target = next(line.split()[1] for line in rust if line.startswith("host:"))
metadata = json.loads(subprocess.check_output([
    "cargo", "metadata", "--offline", "--locked", "--format-version", "1",
    "--filter-platform", target, "--manifest-path", "native/resource-monitor/Cargo.toml",
]))
for crate in metadata["packages"]:
    if crate["id"] == metadata["resolve"]["root"]:
        continue  # Covered by T3-LICENSE.
    root = Path(crate["manifest_path"]).parent
    if "MIT" not in crate["license"].replace("(", "").split():
        raise ValueError(f"Check license for {crate['name']}")
    if crate["repository"] == "https://github.com/madsmtm/objc2":
        # These crates publish their shared notice only in the source repository.
        text = Path(__file__).with_name("OBJC2-LICENSE").read_text()
        template = Path("third-party-licenses/spdx/v3.28.0/MIT.json")
        text += "\n" + json.loads(template.read_text())["licenseText"].replace(
            "Copyright (c) <year> <copyright holders>", "The objc2 contributors")
    else:
        text = (root / ("LICENSE-MIT" if (root / "LICENSE-MIT").exists() else "LICENSE")).read_text()
    unicode_terms = root / "LICENSE-UNICODE"
    if unicode_terms.exists():
        text += "\n" + unicode_terms.read_text()
    notice(crate["name"], crate["version"], crate["license"], text, crate["repository"])

manifest["entries"] = sorted(entries, key=lambda item: item["name"].lower())
output.write_text(json.dumps(manifest, separators=(",", ":"), ensure_ascii=False) + "\n")

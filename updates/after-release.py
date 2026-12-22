# SPDX-License-Identifier: MPL-2.0
"""Point the documentation at a published browser release and raise the version for the next one."""

from pathlib import Path
import re
import sys

root, tag, version, revision, build = Path(sys.argv[1]), *sys.argv[2:]
page = (root / "docs/index.html").read_text()
old_tag, old_version = re.search(r"/download/(v[^/]+)/nostreka-([0-9a-z.]+)-darwin-arm64\.dmg", page).groups()

for name in ("docs/index.html", "README.md", "BUILDING.md", "arch/README.md"):
    path = root / name
    text = path.read_text()
    # Both patterns skip longer versions, and the first also skips Nostreka AI tags.
    text = re.sub(rf"(?<![\w-]){re.escape(old_tag)}(?!\d)", tag, text)
    text = re.sub(rf"(?<![\w.]){re.escape(old_version)}(?!\d)", version, text)
    text = re.sub(r"nostreka-[0-9a-f]{40}-source", f"nostreka-{revision}-source", text) if name.startswith("arch/") else text
    path.write_text(text)

identity = root / "patches/identity.patch"
text = identity.read_text()
following = re.sub(r"\d+$", lambda number: str(int(number[0]) + 1), version)
identity.write_text(text.replace(f'"displayVersion": "{version}"', f'"displayVersion": "{following}"'))
print(f"{old_version} -> {version} in the documentation, {following} is next")

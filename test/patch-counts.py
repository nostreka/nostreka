# SPDX-License-Identifier: MPL-2.0
"""Git apply can silently drop trailing additions when a hunk header is too short."""

from pathlib import Path
import re
import sys

failed = False
for path in sorted(Path("patches").glob("*.patch")):
    lines = path.read_text(encoding="utf-8").split("\n")
    for number, line in enumerate(lines, 1):
        header = re.match(r"@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", line)
        if not header:
            continue

        old = new = 0
        index = number
        while index < len(lines) and lines[index].startswith((" ", "+", "-", "\\")):
            old += lines[index].startswith((" ", "-"))
            new += lines[index].startswith((" ", "+"))
            index += 1

        start, old_count, target, new_count = header.groups()
        if (old, new) != (int(old_count or 1), int(new_count or 1)):
            expected = f"@@ -{start},{old} +{target},{new} @@"
            print(f"{path}:{number}: {header[0]} should be {expected}", file=sys.stderr)
            failed = True

sys.exit(failed)

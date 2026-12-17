# SPDX-License-Identifier: MPL-2.0
"""Catch logical icon URLs lost when replacing Zen’s platform-specific manifest."""

from io import StringIO
from pathlib import Path
import subprocess
import sys

root = Path(__file__).resolve().parents[1]
zen = root / "build" / ("zen-" + (root / "zen.rev").read_text().strip())
manifest = "src/browser/themes/shared/zen-icons/jar.inc.mn"
sys.path.insert(0, str(zen / "engine/python/mozbuild"))
from mozbuild.preprocessor import Preprocessor


def addresses(text, platform):
    source = StringIO(text)
    source.name = str(zen / manifest)
    pp = Preprocessor()
    pp.context[platform] = 1
    pp.out = StringIO()
    pp.do_include(source)
    return {line.lstrip("*+ ").split()[0] for line in pp.out.getvalue().splitlines() if line.strip()}


original = subprocess.check_output(["git", "show", "HEAD:" + manifest], cwd=zen, text=True)
replacement = (root / "overlay" / manifest).read_text()
for platform in ("XP_LINUX", "XP_MACOSX"):
    missing = addresses(original, platform) - addresses(replacement, platform)
    if missing:
        raise SystemExit(f"{platform} missing icons: {', '.join(sorted(missing))}")

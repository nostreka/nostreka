# SPDX-License-Identifier: MPL-2.0
"""Unpack a full update into the application it installs, so its installer needs no new build."""

import lzma
import os
from pathlib import Path
import struct
import sys

os.umask(0o022)
mar, target = map(Path, sys.argv[1:])
data = mar.read_bytes()
magic, index = struct.unpack_from(">4sI", data)
if magic != b"MAR1":
    raise SystemExit(f"Not a MAR archive: {mar}")
end = index + 4 + struct.unpack_from(">I", data, index)[0]
position = index + 4
while position < end:
    offset, size, mode = struct.unpack_from(">III", data, position)
    stop = data.index(b"\0", position + 12)
    name = data[position + 12:stop].decode()
    position = stop + 1
    if name == "updatev3.manifest":  # Instructions for the updater, not a part of the application.
        continue
    path = target / name
    if ".." in path.parts or not path.is_relative_to(target):
        raise SystemExit(f"Unexpected path in {mar.name}: {name}")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(lzma.decompress(data[offset:offset + size]))
    path.chmod(mode)

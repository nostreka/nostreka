# SPDX-License-Identifier: MPL-2.0
"""Install a standalone Nostreka AI release for this user, outside the browser."""

import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory


def unpack(archive, destination):
    # Only the browser supplies a path. Verify a private copy against its bundled pin.
    pin = Path(__file__).with_name('nostreka-ai.sha256').read_text().split()[0]
    package = destination / 'host.tar.gz'
    digest = hashlib.sha256()
    with open(archive, 'rb') as src, package.open('xb') as copy:
        while chunk := src.read(1024 * 1024):
            digest.update(chunk)
            copy.write(chunk)
    if digest.hexdigest() != pin:
        raise SystemExit(2)
    subprocess.run(['/usr/bin/tar', '-xzf', package, '-C', destination], check=True)
    return destination / 'nostreka-ai'


def install():
    os.umask(0o077)
    data = Path(os.environ.get('XDG_DATA_HOME', ''))
    if not data.is_absolute():
        data = Path.home() / '.local/share'
    base = data / 'nostreka'
    base.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = base.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise SystemExit('Unsafe installation directory')
    current = base / 'ai'
    if current.exists() and not current.is_symlink():
        raise SystemExit('Move the existing ai directory aside before installing')
    with TemporaryDirectory(dir=base) as tmp:
        tmp = Path(tmp)
        source = unpack(sys.argv[1], tmp) if len(sys.argv) == 2 else Path(__file__).resolve().parent
        for name in ('node', 'nostreka-ai', 'seszat', 'local-session.py', 'tet/main.mjs'):
            if not (source / name).is_file():
                raise SystemExit('Use the complete Nostreka AI release for this computer')
        platform = {('Linux', 'x86_64'): 'linux-x64', ('Darwin', 'arm64'): 'darwin-arm64'}
        if (source / 'platform').read_text() != platform.get((os.uname().sysname, os.uname().machine)):
            raise SystemExit('Choose the Nostreka AI release for this computer')
        revision = hashlib.sha256((source / 'inputs.sha256').read_bytes()).hexdigest()
        target = base / ('ai-' + revision[:16])
        if not target.exists():
            if source.parent != tmp:
                if source in base.resolve().parents or source == base.resolve():
                    raise SystemExit('Extract the release outside the installation directory')
                source = shutil.copytree(source, tmp / 'nostreka-ai', symlinks=True)
            source.rename(target)
        # Running hosts keep their original code until the next start.
        link = tmp / 'ai'
        link.symlink_to(target.name)
        link.replace(current)
    print(current / 'nostreka-ai')


if __name__ == '__main__':
    install()

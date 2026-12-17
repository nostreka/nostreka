# SPDX-License-Identifier: MPL-2.0
"""Install a standalone Nostreka AI release for this user, outside the browser."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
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


def installation():
    os.umask(0o077)
    data = Path(os.environ.get('XDG_DATA_HOME', ''))
    if not data.is_absolute():
        data = Path.home() / '.local/share'
    base = data / 'nostreka'
    base.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = base.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise SystemExit('Unsafe installation directory')
    return base.resolve()


def update(current, tag, tmp):
    root = current.resolve(strict=True)
    if Path(__file__).resolve().parent != root or not metadata(root):
        raise SystemExit('Run update using the installed command from a trusted release')
    number = subprocess.check_output(
        [root / 'node', root / 'ai-release.mjs', 'download', tag, tmp], text=True)
    platform = (root / 'platform').read_text()
    subprocess.run(['/usr/bin/tar', '-xzf', tmp / f'nostreka-ai-{platform}.tar.gz', '-C', tmp], check=True)
    source = tmp / 'nostreka-ai'
    if metadata(source) != {**metadata(root), 'build': int(number)}:
        raise SystemExit('Mismatched update')
    return source


def metadata(root):
    path = root / 'release.json'
    return json.loads(path.read_text()) if path.exists() else None


def install(base, archive=None, tag=None):
    current = base / 'ai'
    if current.exists() and not current.is_symlink():
        raise SystemExit('Move the existing ai directory aside before installing')
    with (base / 'install.lock').open('a') as lock, TemporaryDirectory(dir=base) as tmp:
        fcntl.flock(lock, fcntl.LOCK_EX)
        tmp = Path(tmp)
        source = (update(current, tag, tmp) if tag is not None else
                  unpack(archive, tmp) if archive else Path(__file__).resolve().parent)
        validate(source)
        platform = {('Linux', 'x86_64'): 'linux-x64', ('Darwin', 'arm64'): 'darwin-arm64'}
        if (source / 'platform').read_text() != platform.get((os.uname().sysname, os.uname().machine)):
            raise SystemExit('Choose the Nostreka AI release for this computer')
        revision = digest(source)
        target = base / ('ai-' + revision[:16])
        if current.exists() and metadata(current) and tag is None and current.resolve() != target:
            raise SystemExit('Use the installed nostreka-ai update TAG for signed upgrades')
        if target.is_symlink():
            raise SystemExit('Unsafe release directory')
        if not target.exists():
            if source.parent != tmp:
                if source in base.resolve().parents or source == base.resolve():
                    raise SystemExit('Extract the release outside the installation directory')
                source = shutil.copytree(source, tmp / 'nostreka-ai', symlinks=True)
            source.rename(target)
        else:
            validate(target)
            if digest(target) != revision:
                raise SystemExit('Different release already installed at this path')
        if current.resolve() == target:
            return current
        # A managed host's clients and pairing command must also keep using
        # the running release. Only its next cold start consumes this link.
        destination = current
        if tag is not None and (base / 'hosting.json').exists():
            destination = base / 'ai-next'
            if destination.exists() and metadata(destination)['build'] >= metadata(target)['build']:
                raise SystemExit('An equal or newer update is already pending')
        previous = None
        if current.is_symlink():
            try:
                previous = current.resolve(strict=True)
            except OSError:
                pass
        link = tmp / 'ai'
        link.symlink_to(target.name)
        link.replace(destination)
        if destination == current:
            prune(base, previous=previous)
    return current


def activate(base):
    with (base / 'install.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        pending = base / 'ai-next'
        if not pending.is_symlink():
            prune(base)
            return
        current = base / 'ai'
        try:
            previous, candidate = metadata(current), metadata(pending)
            validate(pending)
            if (pending.resolve() != base / ('ai-' + digest(pending)[:16]) or
                    previous['key'] != candidate['key'] or previous['build'] >= candidate['build']):
                raise ValueError()
        except (OSError, ValueError, TypeError, KeyError, SystemExit):
            print('Invalid pending release. Starting the installed version.', file=sys.stderr)
            return
        previous_target = None
        if current.is_symlink():
            try:
                previous_target = current.resolve(strict=True)
            except OSError:
                pass
        pending.replace(current)
        prune(base, previous=previous_target)
        os.execv(sys.executable, [sys.executable, '-I', current / 'service.py', 'run'])


RELEASE_DIR = re.compile(r'ai-[0-9a-f]{16}')


def remove_tree(path):
    try:
        shutil.rmtree(path)
        return
    except OSError:
        pass
    if sys.platform == 'darwin':
        try:
            subprocess.run(['/bin/chmod', '-RN', str(path)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        except OSError:
            pass
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass
    for root, dirs, files in os.walk(path):
        for name in dirs:
            entry = os.path.join(root, name)
            if not os.path.islink(entry):
                try:
                    os.chmod(entry, 0o700)
                except OSError:
                    pass
        for name in files:
            entry = os.path.join(root, name)
            if not os.path.islink(entry):
                try:
                    os.chmod(entry, 0o600)
                except OSError:
                    pass
    shutil.rmtree(path, ignore_errors=True)


def prune(base, keep=1, previous=None):
    try:
        base = Path(base)
        protected = set()
        for name in ('ai', 'ai-next'):
            link = base / name
            if link.is_symlink():
                try:
                    protected.add(link.resolve(strict=True))
                except OSError:
                    pass
        if previous is not None:
            try:
                prev = Path(previous).resolve(strict=True)
                if prev.parent == base.resolve() and RELEASE_DIR.fullmatch(prev.name) and prev not in protected:
                    protected.add(prev)
                    keep = max(0, keep - 1)
            except OSError:
                pass
        candidates = []
        for entry in base.iterdir():
            if entry.is_symlink() or not entry.is_dir() or not RELEASE_DIR.fullmatch(entry.name):
                continue
            try:
                resolved = entry.resolve(strict=True)
                if resolved in protected:
                    continue
                candidates.append((entry.stat().st_mtime_ns, entry.name, entry))
            except OSError:
                continue
        candidates.sort(reverse=True)
        for _, _, entry in candidates[keep:]:
            remove_tree(entry)
    except OSError:
        pass


def digest(source):
    return hashlib.sha256((source / 'inputs.sha256').read_bytes() +
                          (source / 'release.json').read_bytes()).hexdigest()


def validate(source):
    for name in ('node', 'nostreka-ai', 'seszat', 'local-session.py', 'tet/main.mjs',
                 'service.py', 'ai-release.mjs', 'connect/listener.mjs', 'connect/pair.mjs',
                 'node_modules/@seszat/server/dist/bin.mjs', 'node_modules/@seszat/sdk/dist/index.js'):
        path = source / name
        if not path.is_file() or not path.stat().st_size:
            raise SystemExit('Use the complete Nostreka AI release for this computer')
    if not all(os.access(source / name, os.X_OK) for name in ('node', 'nostreka-ai', 'seszat')):
        raise SystemExit('Missing Nostreka AI executable')
    metadata(source)


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--update':
        try:
            install(installation(), tag=sys.argv[2])
        except (OSError, ValueError, subprocess.CalledProcessError):
            raise SystemExit('Update failed. The installed release is unchanged.')
        print('Update verified. Running work continues on the current version until the next service start.')
    else:
        print(install(installation(), *sys.argv[1:]) / 'nostreka-ai')

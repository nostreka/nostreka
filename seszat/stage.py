# SPDX-License-Identifier: MPL-2.0
"""Stage the client SDK or the complete standalone host with its native runtime."""

import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys

key, release = sys.argv[1:3]
stage, archives = map(Path, sys.argv[3:5])
client = sys.argv[5:] == ['--client']
modules = stage / 'node_modules'
mac = key == 'darwin-arm64'
abi = key if mac else key + '-gnu'
# SHA-256 of bin/node from the corresponding official Node.js 26.14.0 distribution.
node = modules / ('node-bin-darwin-arm64' if mac else 'node-linux-x64')
checksum = ('dd4bddbcbdb164dad81b35c610223711f43b3ff77c6c93115eb1dfa54aed1c13' if mac else
            '60d8c15fd5297c82b93afb606a1031a05abff9d2b7d00dc7db1a280198a774bb')
binary = node / 'bin/node'
if hashlib.sha256(binary.read_bytes()).hexdigest() != checksum:
    raise SystemExit('Unexpected Node executable')
binary.replace(stage / 'node')
(node / 'LICENSE').replace(stage / 'LICENSE-Node')
shutil.rmtree(node)
if (modules / '.bin').exists():
    shutil.rmtree(modules / '.bin')
(modules / '.package-lock.json').unlink()
(stage / 'package-lock.json').unlink()
(stage / 'package.json').unlink()
(stage / 'platform').write_text(key)

# Exclude development-only material from both installed runtimes.
effect = modules / 'effect'
for directory in ('src', 'ai-docs'):
    shutil.rmtree(effect / directory)
for file in ('AGENTS.md', 'CLAUDE.md'):
    (effect / file).unlink()
for pattern in ('*.map', '*.d.ts'):
    for file in (effect / 'dist').rglob(pattern):
        file.unlink()

# Keep the server entry point and SDK importable in their original module layout.
packages = ['contracts', 'sdk']
if not client:
    packages.append('server')
for package in packages:
    folder = modules / '@seszat' / package
    folder.mkdir(parents=True)
    subprocess.run(['tar', '-xzf', archives / f'seszat-{package}-{release}.tgz',
                    '-C', folder, '--strip-components=1'], check=True)
    manifest = json.loads((folder / 'package.json').read_text())
    if manifest['name'] != f'@seszat/{package}' or manifest['version'] != release:
        raise SystemExit(f'Expected @seszat/{package} {release}')
    entry = folder / 'dist' / ('bin.mjs' if package == 'server' else 'index.js')
    if not entry.is_file() or not entry.stat().st_size:
        raise SystemExit(f'Missing entry point for @seszat/{package}')
    for name, version in manifest['dependencies'].items():
        if name.startswith(('@anthropic-ai/', '@cursor/')):
            raise SystemExit(f'Unexpected dependency {name}. Build with seszat/standalone.patch.')
        if json.loads((modules / name / 'package.json').read_text())['version'] != version:
            raise SystemExit(f'Unmatched runtime dependency {name}')

# Both ends of a direct connection use this WebRTC library. See the patch for
# why its own limits made a remote page wait.
subprocess.run(['patch', '-p1', '--batch', '--fuzz=0', '-d', modules / 'werift',
                '-i', Path(__file__).with_name('werift.patch').resolve()], check=True)

if client:
    sys.exit(0)

shutil.copy2(Path(__file__).with_name('launcher'), stage / 'seszat')

# npm treats the native libraries as optional. A finished host needs each one.
for package in (f'@napi-rs/canvas-{abi}', f'@ff-labs/fff-bin-{abi}', f'@koromix/koffi-{key}', f'@yuuang/ffi-rs-{abi}',
                '@transcribe-cpp/darwin-arm64-metal' if mac else '@transcribe-cpp/linux-x64-cpu-vulkan'):
    if not (modules / package / 'package.json').is_file():
        raise SystemExit(f'Missing native package {package}')
pty = modules / 'node-pty'
shutil.rmtree(pty / 'third_party/conpty')
for folder in (pty / 'prebuilds').iterdir():
    if folder.name != key:
        shutil.rmtree(folder)
if not (pty / 'prebuilds' / key / 'pty.node').is_file():
    raise SystemExit('Missing native node-pty library')

# onnxruntime-node includes all targets, including the Windows DirectML runtime.
ort = modules / 'onnxruntime-node'
bindings = ort / 'bin/napi-v6'
platform, arch = key.split('-')
for folder in bindings.iterdir():
    if folder.name != platform:
        shutil.rmtree(folder)
for folder in (bindings / platform).iterdir():
    if folder.name != arch:
        shutil.rmtree(folder)
target = bindings / platform / arch
if mac:
    (target / 'libonnxruntime.1.31.1.dylib').unlink()
library = 'libonnxruntime.1.dylib' if mac else 'libonnxruntime.so.1'
if not (target / 'onnxruntime_binding.node').is_file() or not (target / library).is_file():
    raise SystemExit(f'Missing ONNX Runtime for {key}')
for folder in ('script', 'lib'):
    shutil.rmtree(ort / folder)

# Runtime packages keep their licenses. The engine includes separate notices for
# bundled code (including fff). The binary-only bindings use the parent license.
for scope, license_file in [('@koromix', 'koffi/LICENSE.txt'), ('@yuuang', 'ffi-rs/LICENSE')]:
    for folder in (modules / scope).iterdir():
        shutil.copyfile(modules / license_file, folder / 'LICENSE')
for scope in ('@anthropic-ai', '@cursor'):
    if any(modules.rglob(scope)):
        raise SystemExit(f'Unexpected commercial package scope {scope}')

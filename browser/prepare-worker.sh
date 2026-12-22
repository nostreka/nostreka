#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Convert pinned upstream releases into the two offline assemble-worker inputs.
set -euo pipefail
export LC_ALL=C
umask 077
[[ $# == 2 && $EUID != 0 ]] || { echo "Usage (non-root): bash browser/prepare-worker.sh CACHE OUTPUT" >&2; exit 1; }
pins=$(realpath "$(dirname "$0")/worker-inputs.sha256")
mkdir -p "$1"
cache=$(realpath "$1")
mkdir "$2"
out=$(realpath "$2")
tmp=$(mktemp -d "$out/.prepare-XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
mkdir -p upstream sdk native/{lib,notices}
while read -r hash url; do
  name=${url##*/}
  if [[ ! -f $cache/$name ]]; then
    curl -fsSL --proto '=https' --retry 3 "$url" -o download
    echo "$hash  download" | sha256sum --check
    mv download "$cache/$name"
  fi
  cp "$cache/$name" "upstream/$name"
  echo "$hash  upstream/$name" | sha256sum --check
done < "$pins"

# The full standalone build includes license texts for its static dependencies.
# Keep the self-contained executable and standard library, without SDK, tests,
# package management, Berkeley DB, interactive terminals or GUI extensions.
bsdtar -xf upstream/cpython-*.tar.zst python/licenses python/install/bin/python3.13 python/install/lib/python3.13
mv python standalone
mkdir -p python/{bin,lib}
mv standalone/install/bin/python3.13 python/bin/python3
mv standalone/install/lib/python3.13 python/lib/
stdlib=python/lib/python3.13
rm -rf "$stdlib"/{config-3.13-*,_sysconfigdata_*.py,ensurepip,site-packages,test,idlelib,tkinter,turtledemo,curses}
rm "$stdlib"/lib-dynload/{_dbm,_curses,_curses_panel,readline,_tkinter}.*.so "$stdlib"/lib-dynload/*test*.so
strip --strip-unneeded python/bin/python3 "$stdlib"/lib-dynload/*.so
{
  echo "CPython 3.13.18, python-build-standalone 20261215. Pinned upstream inputs:"
  cat "$pins"
  echo "Runtime subset with debug symbols, build files, tests, pip, Berkeley DB and GUI/terminal modules removed."
  cat "$stdlib/LICENSE.txt"
  for license in standalone/licenses/LICENSE.{cpython,bzip2,libffi,mpdecimal,openssl-3,liblzma,sqlite,libuuid,zlib-ng,zlib,expat,zstd}.txt; do
    printf '\n%s\n' "${license##*/}"
    cat "$license"
  done
} > python/NOTICES

bsdtar -xf upstream/jxl-debs-*.tar 'libjxl_*.deb' 'libjxl-dev_*.deb'
for package in upstream/*.deb libjxl*.deb; do
  dpkg-deb -x "$package" sdk
done
cp -R sdk/usr/include native/
libs=sdk/usr/lib/x86_64-linux-gnu
cp -L "$libs"/{libjxl.so,libdeflate.so} native/lib/
library() {
  local name=$1
  shift
  cp -L "$libs/$name" native/lib/
  cat "$@" > "native/notices/$name"
}
doc=sdk/usr/share/doc
licenses=sdk/usr/share/common-licenses
library liblz4.so.1 "$doc/liblz4-1/copyright"
library libdeflate.so.0 "$doc/libdeflate0/copyright"
for name in libbrotli{enc,dec,common}.so.1; do
  library "$name" "$doc/libbrotli1/copyright"
done
for name in libjxl{,_cms}.so.0.13; do
  library "$name" "$doc/libjxl/copyright" "$licenses/Apache-2.0"
  printf '\nHighway 1.2.0 (Google)\n' >> "native/notices/$name"
  cat upstream/LICENSE >> "native/notices/$name"
done
library libstdc++.so.6 "$doc/gcc-12-base/copyright" "$licenses/GPL-3"
libs=sdk/lib/x86_64-linux-gnu
library libgcc_s.so.1 "$doc/gcc-12-base/copyright" "$licenses/GPL-3"

for tree in python native; do
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --format=gnu \
    --mode=u=rwX,go=rX --exclude=__pycache__ --exclude='*.pyc' -czf "$out/$tree.tar.gz" "$tree"
done
cd "$out"
sha256sum python.tar.gz native.tar.gz

#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail

# Use the same verified installer and revision as the browser release.
archive=${1:?expected the absolute path to the Linux browser tarball}
[[ $archive = /* && -f $archive ]]
export BROWSER_COMMIT=${2:?expected the browser source commit}
export BROWSER_SHA256=${3:?expected the installer SHA-256}
[[ ${archive##*/} =~ ^nostreka-([0-9][0-9a-z.]*)-linux-x64\.tar\.gz$ ]]
export BROWSER_VERSION=${BASH_REMATCH[1]}
[[ $BROWSER_COMMIT =~ ^[0-9a-f]{40}$ && $BROWSER_SHA256 =~ ^[0-9a-f]{64}$ ]]
out=${4:?expected an empty output directory}
[[ $out = /* ]] || { echo "Expected an absolute output directory" >&2; exit 1; }
# Keep the package identical when retrying a partially uploaded release.
SOURCE_DATE_EPOCH=$(git show -s --format=%ct "$BROWSER_COMMIT")
export SOURCE_DATE_EPOCH
mkdir -p "$out"

docker run --rm --platform linux/amd64 --network none \
  --user "$(id -u):$(id -g)" -e HOME=/work -w /work \
  -e SOURCE_DATE_EPOCH -e BROWSER_VERSION -e BROWSER_COMMIT -e BROWSER_SHA256 -e ARCH_VERSIONS \
  -v "$(cd "$(dirname "$0")" && pwd):/recipe:ro" \
  -v "$archive:/installer:ro" -v "$out:/work" \
  archlinux:base-devel@sha256:77c25013573c376b92eb96021aa0e2920d7430c0cb81c44dcfe98838d4b05b4a bash -euc '
    for previous in ${ARCH_VERSIONS:-}; do
      if (( $(vercmp "$BROWSER_VERSION-1" "$previous") < 0 )); then
        echo "Refusing to downgrade the Arch repository from $previous" >&2
        exit 1
      fi
    done
    ln -s /installer "nostreka-$BROWSER_VERSION-linux-x64.tar.gz"
    cp /recipe/{PKGBUILD,nostreka.desktop,policies.json} .
    export PACKAGER="Nostreka Arch Linux"
    makepkg --nodeps --clean --noconfirm
    repo-add nostreka.db.tar.gz nostreka-bin-*.pkg.tar.zst
    for index in nostreka.db nostreka.files; do mv -f "$index.tar.gz" "$index"; done
  '

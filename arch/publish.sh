#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail

archive=${1:?expected the Linux browser tarball}
sha=${2:?expected the browser source commit}
checksum=${3:?expected the installer SHA-256}
out=${4:?expected a fresh output directory}
repo=nostreka/nostreka
tag=arch-x86_64
key=449F455FF475AF1BC3D3DFBABA4FD8150B9AD3FF
assets=$(gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name')
ARCH_VERSIONS=$(sed -nE 's/^nostreka-bin-([0-9a-z.]+-[0-9]+)-x86_64\.pkg\.tar\.zst$/\1/p' <<<"$assets")
export ARCH_VERSIONS

"$(dirname "$0")/build.sh" "$archive" "$sha" "$checksum" "$out"
cd "$out"
packages=(nostreka-bin-*.pkg.tar.zst)
package=${packages[0]}
gpg --batch --export "$key" > arch-key.gpg

download() {
  curl --fail --location --silent --show-error --retry 3 \
    "https://github.com/$repo/releases/download/$tag/$1" -o "remote-$1"
}

verify() {
  gpgv --keyring "$PWD/arch-key.gpg" "$1.sig" "$1"
}

sign() {
  gpg --batch --local-user "$key" --detach-sign "$1"
  verify "$1"
}

# GitHub can cache the old redirects for the index and its signature independently.
wait_for_index() {
  local index=$1 delay
  for delay in 0 5 10 20 40 60 60 60; do
    if ((delay)); then
      echo "Waiting ${delay}s for the public $index and signature to update." >&2
      sleep "$delay"
    fi
    if download "$index" && download "$index.sig" &&
       cmp -s "$index" "remote-$index" && cmp -s "$index.sig" "remote-$index.sig" &&
       verify "remote-$index"; then
      return 0
    fi
  done
  echo "The public $index and signature still don't match the uploaded pair." >&2
  return 1
}

# A retry can complete a missing signature but must never replace a package.
if ! grep -Fxq "$package" <<<"$assets"; then
  sign "$package"
  gh release upload "$tag" --repo "$repo" "$package"
fi
download "$package"
cmp "$package" "remote-$package"
if ! grep -Fxq "$package.sig" <<<"$assets"; then
  [[ -f $package.sig ]] || sign "$package"
  gh release upload "$tag" --repo "$repo" "$package.sig"
fi
download "$package.sig"
verify "remote-$package"

# repo-add timestamps its archives. Compare their contents on a retry.
for index in nostreka.files nostreka.db; do
  if download "$index" && download "$index.sig" && verify "remote-$index" &&
     tar -xzOf "remote-$index" > remote-contents && tar -xzOf "$index" > contents &&
     cmp -s contents remote-contents; then
    continue
  fi
  sign "$index"
  gh release upload "$tag" --repo "$repo" --clobber "$index" "$index.sig"
  wait_for_index "$index"
done
echo "Verified $package and signed pacman databases on $tag."

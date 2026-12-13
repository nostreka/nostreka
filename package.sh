#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail

cd "$(dirname "$0")"
case "${1-}" in
  ""|--mar) ;;
  *) echo "Usage: ./package.sh [--mar]" >&2; exit 2 ;;
esac
zen=$(cat zen.rev)
engine="$PWD/build/zen-$zen/engine"
dist="$engine/obj-nostreka/dist/nostreka"
out="$PWD/build/archives"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) key=linux-x64; resources=nostreka ;;
  Darwin-arm64) key=darwin-arm64; resources=Nostreka.app/Contents/Resources ;;
  *) echo "Unsupported build platform" >&2; exit 1 ;;
esac
host="$out/seszat-$key.tar.gz"
if [[ ! -s "$host" || ! -d "$dist" ]]; then
  echo "Build the browser and run ./build-seszat.sh --package first." >&2
  exit 1
fi

# Work on a copy. Both standalone builds remain usable between releases.
stage=$(mktemp -d "$out/.package.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/image"
if [[ $key == darwin-* ]]; then
  ditto "$dist/Nostreka.app" "$stage/image/Nostreka.app"
else
  cp -a "$dist" "$stage/image/nostreka"
fi
app="$stage/image/$resources"
version=$(sed -n 's/^Version=//p' "$app/application.ini")
revision=$(sed -n 's/^SourceStamp=//p' "$app/application.ini")
firefox=$(sed -n 's/^Milestone=//p' "$app/platform.ini")
[[ $version =~ ^[0-9a-z.]+$ && $revision =~ ^[0-9a-f]{40}$ && $firefox =~ ^[0-9.]+$ ]]
mkdir "$app/seszat"
tar -xzf "$host" -C "$app/seszat" --strip-components=1
cp local-session.py LICENSE TRADEMARK.md seszat/{T3-LICENSE,COPYING,COPYING.LESSER} "$app/seszat/"
test -x "$app/seszat/t3"
test -s "$app/seszat/client/index.html"
if ! bash seszat/inputs.sh | cmp - "$app/seszat/resource-monitor/inputs.sha256" ||
    [[ -d $app/seszat/node_modules/@cursor || -d $app/seszat/node_modules/@anthropic-ai ]] ||
    ! grep -q '"name":"Node.js"' "$app/seszat/client/third-party-licenses.json"; then
  echo 'Rebuild the host archive with ./build-seszat.sh --package.' >&2
  exit 1
fi
cat > "$app/seszat/NOTICE" <<EOF
Nostreka $version is an independent browser based on Zen and Firefox.
Its conversation host is an unofficial fork of T3 Code, unaffiliated with
T3 Tools, Inc. T3 Tools, Inc. neither endorses nor maintains this build.
See about:license in the browser, T3-LICENSE and client/third-party-licenses.json.

The HEIC decoder uses heic-to, libheif and libde265. The speech encoder uses
LAME (https://lame.sourceforge.net/) through @breezystack/lamejs. These
libraries are covered by the GNU LGPL. See COPYING.LESSER and COPYING.

Corresponding source archive: nostreka-$revision-source.tar
Nostreka revision: $revision
Firefox source: $firefox
Zen revision: $zen
T3 revision: $(cat seszat/t3.rev)
EOF

# Gecko creates this list before the host is bundled. Include obsolete host
# assets in the next complete update, before signing the macOS bundle.
(cd "$app" && python3 "$engine/config/createprecomplete.py")

if [[ $key == darwin-* ]]; then
  file="nostreka-$version-$key.dmg"
  bundle="$stage/image/Nostreka.app"
  # The updater has its own nested framework in builds with MAR support.
  for helper in "$bundle"/Contents/MacOS/updater.app/Contents/Frameworks/*.framework \
    "$bundle"/Contents/MacOS/*.app "$bundle"/Contents/Frameworks/*.framework; do
    [[ -e $helper ]] || continue
    codesign --force --sign - --timestamp=none "$helper"
  done
  codesign --force --sign - --timestamp=none "$bundle"
  codesign --verify --deep --strict "$bundle"
  ln -s /Applications "$stage/image/Applications"
  hdiutil create -quiet -volname Nostreka -srcfolder "$stage/image" \
    -format UDZO "$stage/$file"
  hdiutil verify -quiet "$stage/$file"
else
  file="nostreka-$version-$key.tar.gz"
  tar -czf "$stage/$file" -C "$stage/image" nostreka
fi
if [[ ${1-} == --mar ]]; then
  ./updates/make-mar.sh "$engine" "$stage/image/${resources%%/*}" "$out"
fi
mv "$stage/$file" "$out/$file"
cd "$out"
if [[ $key == darwin-* ]]; then
  shasum -a 256 "$file" > "$file.sha256"
else
  sha256sum "$file" > "$file.sha256"
fi
echo "Built $out/$file"

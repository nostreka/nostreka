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
  Linux-x86_64) key=linux-x64; resources=nostreka; sha=(sha256sum) ;;
  Darwin-arm64) key=darwin-arm64; resources=Nostreka.app/Contents/Resources; sha=(shasum -a 256) ;;
  *) echo "Unsupported build platform" >&2; exit 1 ;;
esac
host="$out/nostreka-ai-$key.tar.gz"
if [[ ! -s "$host" || ! -d "$dist" ]]; then
  echo "Build the browser and run ./build-seszat.sh --package first." >&2
  exit 1
fi

(cd "$out" && "${sha[@]}" -c "nostreka-ai-$key.tar.gz.sha256")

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
tar -xzf "$host" --strip-components=1 -C "$app/seszat"
test -x "$app/seszat/nostreka-ai"
test -s "$app/seszat/web/main.mjs"
test -x "$app/seszat/node"
test -x "$app/seszat/seszat"
test -s "$app/seszat/client/main.mjs"
test -s "$app/seszat/client/view/index.html"
for file in connect/{owner.mjs,OWNER.md} overlay/src/zen/urlbar/NostrekaConnect.sys.mjs \
    shared/{host-grant,seszat}.mjs tet/{main,devices}.mjs client/transcript.mjs node_modules/@seszat/server/dist/bin.mjs; do
  test -s "$app/seszat/$file" || { echo "Missing seszat/$file" >&2; exit 1; }
done
test -s "$app/seszat/tet/LICENSE-Nod"
test -s "$app/seszat/LICENSE-Node"
test -s "$app/seszat/node_modules/@seszat/server/THIRD_PARTY_NOTICES"
if ! bash seszat/inputs.sh | cmp - "$app/seszat/inputs.sha256" ||
    [[ -d $app/seszat/node_modules/@cursor || -d $app/seszat/node_modules/@anthropic-ai ]]; then
  echo 'Rebuild the host archive with ./build-seszat.sh --package.' >&2
  exit 1
fi
cat > "$app/seszat/NOTICE" <<EOF
Nostreka $version is an independent browser based on Zen and Firefox.
Its conversation host is a locally modified Seszat 1.2.2, derived from
T3 Code. T3 Tools, Inc. neither endorses nor maintains this build.
See about:license in the browser, T3-LICENSE, LICENSE-Node, client/NOTICES, tet/NOTICE,
node_modules/@seszat/server/THIRD_PARTY_NOTICES and each package's license.

The speech encoder uses LAME (https://lame.sourceforge.net/) through
@breezystack/lamejs under the GNU LGPL. See COPYING.LESSER and COPYING.

Corresponding source archive: nostreka-$revision-source.tar
Nostreka revision: $revision
Firefox source: $firefox
Zen revision: $zen
EOF

# Gecko creates this list before the host is bundled. Include obsolete host
# assets in the next complete update, before signing the macOS bundle.
(cd "$app" && python3 "$engine/config/createprecomplete.py")

if [[ $key == darwin-* ]]; then
  file="nostreka-$version-$key.dmg"
  bundle="$stage/image/Nostreka.app"
  # Sign the runtime inside Resources before sealing the outer bundle.
  find "$app/seszat" -type f \( -name node -o -name '*.node' -o -name '*.dylib' -o -name spawn-helper \) \
    -exec codesign --force --sign - --timestamp=none {} +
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
"${sha[@]}" "$file" > "$file.sha256"
echo "Built $out/$file"

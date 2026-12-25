#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail

cd "$(dirname "$0")"
usage="Usage: ./package.sh [--mar|--release|--installer]"
[[ $# -le 1 ]] || { echo "$usage" >&2; exit 2; }
case "${1-}" in
  ""|--mar|--release|--installer) ;;
  *) echo "$usage" >&2; exit 2 ;;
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

installer() {
  local image=$1 version file
  version=$(sed -n 's/^Version=//p' "$image/$resources/application.ini")
  if [[ $key == darwin-* ]]; then
    file="nostreka-$version-$key.dmg"
    python3 updates/package-macos.py dmg "$image/Nostreka.app" "$out/$file" "${2-}"
  else
    file="nostreka-$version-$key.tar.gz"
    tar -czf "$out/$file" -C "$image" nostreka
  fi
  (cd "$out" && "${sha[@]}" "$file" > "$file.sha256")
  echo "Built $out/$file"
}

# --release leaves the signed application here, so --installer packages the same files later.
release="$out/release"
if [[ ${1-} == --installer ]]; then
  [[ -d $release ]] || { echo "Run ./package.sh --release first." >&2; exit 1; }
  installer "$release" --release
  rm -rf -- "$release"
  exit
fi

client=nostreka-client-$key.tar.gz
if [[ ! -s "$out/$client" || ! -d "$dist" ]]; then
  echo "Build the browser and run ./build-seszat.sh --client first." >&2
  exit 1
fi
(cd "$out" && "${sha[@]}" "$client" | cmp - "$client.sha256")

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
image="$stage/image/${resources%%/*}"
if [[ ${1-} == --release ]]; then
  : "${NOSTREKA_UPDATE_BASE_URL:?Set the browser update base URL}"
  : "${NOSTREKA_UPDATE_CERT:?Set the public MAR certificate path}"
  [[ $NOSTREKA_UPDATE_CERT == /* && -s $NOSTREKA_UPDATE_CERT ]]
  head=$(git rev-parse --verify HEAD)
  changes=$(git status --porcelain)
  if [[ $revision != "$head" || ${NOSTREKA_REVISION:-$head} != "$head" || -n $changes ]]; then
    echo "Build and package the browser from the same clean release commit." >&2
    exit 1
  fi
  ./updates/make-mar.sh "$engine" "$image" "$stage" --check
elif [[ ${1-} == --mar ]]; then
  ./updates/make-mar.sh "$engine" "$image" "$stage" --check
fi
runtime="$app/nostreka-client"
if [[ -e $app/seszat || -e $runtime ]]; then
  echo 'Use a clean browser build without a bundled runtime.' >&2
  exit 1
fi
# A cross-staged client must not replace browser files or introduce links.
python3 - "$out/$client" "$app" <<'PY'
from pathlib import Path
import sys
import tarfile

with tarfile.open(sys.argv[1], "r:gz") as archive:
    for entry in archive:
        path = Path(entry.name)
        if (not path.parts or path.parts[0] != "nostreka-client" or ".." in path.parts
                or not (entry.isfile() or entry.isdir())):
            raise SystemExit(f"Unexpected client archive entry: {entry.name}")
    archive.extractall(sys.argv[2])
PY
test -x "$runtime/node"
test -x "$runtime/nostreka-install"
[[ $(cat "$runtime/platform") == "$key" ]]
for file in ai-release.mjs nostreka-ai.pub.pem client/{main.mjs,view/index.html,NOTICES} LICENSE-Node rust-notices/THIRD_PARTY_NOTICES node_modules/@seszat/{sdk,contracts}/package.json; do
  test -s "$runtime/$file" || { echo "Missing $file" >&2; exit 1; }
done
for file in seszat nostreka-ai tet connect web node_modules/{@seszat/server,node-pty}; do
  [[ ! -e $runtime/$file ]] || { echo "Unexpected host component $file" >&2; exit 1; }
done
if ! bash seszat/inputs.sh --client | cmp - "$runtime/inputs.sha256"; then
  echo 'Rebuild the client archive with ./build-seszat.sh --client.' >&2
  exit 1
fi
cmp seszat/werift-LICENSE "$runtime/node_modules/werift/LICENSE"
cat > "$runtime/NOTICE" <<EOF
Nostreka $version is an independent browser based on Zen and Firefox.
Its conversation client uses the Seszat SDK, derived from T3 Code.
T3 Tools, Inc. neither endorses nor maintains this build.
See about:license in the browser, T3-LICENSE, LICENSE-Node, rust-notices/, client/NOTICES
and each package's license.

Corresponding source archive: nostreka-$revision-source.tar
Nostreka revision: $revision
Firefox source: $firefox
Zen revision: $zen
EOF

# Gecko creates this list before the conversation client is added.
(cd "$app" && python3 "$engine/config/createprecomplete.py")

if [[ $key == darwin-* ]]; then
  python3 updates/package-macos.py app "$engine" "$image" "$stage" "${1-}"
fi
if [[ ${1-} == --mar || ${1-} == --release ]]; then
  ./updates/make-mar.sh "$engine" "$image" "$out"
fi
if [[ ${1-} == --release ]]; then
  rm -rf -- "$release"
  mv "$stage/image" "$release"
elif [[ ${1-} == --mar && ${NOSTREKA_SKIP_INSTALLER:-0} == 1 ]]; then
  :
else
  installer "$stage/image"
fi

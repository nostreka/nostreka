#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail

cd "$(dirname "$0")"
[[ $# -le 1 ]] || { echo "Usage: ./package.sh [--mar|--release]" >&2; exit 2; }
case "${1-}" in
  ""|--mar|--release) ;;
  *) echo "Usage: ./package.sh [--mar|--release]" >&2; exit 2 ;;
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
[[ $(cat "$runtime/platform") == "$key" ]]
for file in install.py client/{main.mjs,view/index.html,NOTICES} LICENSE-Node node_modules/@seszat/{sdk,contracts}/package.json; do
  test -s "$runtime/$file" || { echo "Missing $file" >&2; exit 1; }
done
for file in seszat nostreka-ai local-session.py tet connect web node_modules/{@seszat/server,node-pty}; do
  [[ ! -e $runtime/$file ]] || { echo "Unexpected host component $file" >&2; exit 1; }
done
if ! bash seszat/inputs.sh --client | cmp - "$runtime/inputs.sha256"; then
  echo 'Rebuild the client archive with ./build-seszat.sh --client.' >&2
  exit 1
fi
# The npm tarball includes the libwebrtc notices but omits werift’s own license.
cp seszat/werift-LICENSE "$runtime/node_modules/werift/LICENSE"

# An optional companion archive stays outside the app. Pin only the matching release.
host=nostreka-ai-$key.tar.gz
if [[ -f $out/$host ]]; then
  (cd "$out" && "${sha[@]}" "$host" | cmp - "$host.sha256")
  if [[ ${1-} == --release ]]; then
    grep -F "  $host" updates/nostreka-ai.sha256 | cmp - "$out/$host.sha256"
  fi
  # The host guide can change between the AI and browser releases.
  bash seszat/inputs.sh | sed '/  HOST\.md$/d' > "$stage/host-inputs"
  tar -xOzf "$out/$host" nostreka-ai/inputs.sha256 | sed '/  HOST\.md$/d' | cmp - "$stage/host-inputs"
  cp "$out/$host.sha256" "$runtime/nostreka-ai.sha256"
fi
cat > "$runtime/NOTICE" <<EOF
Nostreka $version is an independent browser based on Zen and Firefox.
Its conversation client uses the Seszat SDK, derived from T3 Code.
T3 Tools, Inc. neither endorses nor maintains this build.
See about:license in the browser, T3-LICENSE, LICENSE-Node, client/NOTICES
and each package's license.

Corresponding source archive: nostreka-$revision-source.tar
Nostreka revision: $revision
Firefox source: $firefox
Zen revision: $zen
EOF

# Gecko creates this list before the conversation client is added.
(cd "$app" && python3 "$engine/config/createprecomplete.py")

if [[ $key == darwin-* ]]; then
  file="nostreka-$version-$key.dmg"
  python3 updates/package-macos.py "$engine" "$image" "$stage/$file" "${1-}"
else
  file="nostreka-$version-$key.tar.gz"
  tar -czf "$stage/$file" -C "$stage/image" nostreka
fi
if [[ ${1-} == --mar || ${1-} == --release ]]; then
  ./updates/make-mar.sh "$engine" "$image" "$out"
fi
mv "$stage/$file" "$out/$file"
cd "$out"
"${sha[@]}" "$file" > "$file.sha256"
echo "Built $out/$file"

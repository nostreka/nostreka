#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# --upstream downloads the pinned Seszat, Tasks and Remote Tabs sources and packages.
# --remote-tabs downloads only Remote Tabs, which the desktop browser needs.
# --bump [version] pins the latest (or specified) Seszat release and verifies standalone.patch.
# SESZAT_TARGET=darwin-arm64 cross-stages a Mac runtime on Linux.
set -euo pipefail
unset CDPATH
cd "$(dirname "$0")"
root=$PWD
release=1.2.61
tasks_release=0.2.1
lab=$root/build/packlab
mode=${1-}
case "$mode" in
  ''|--upstream|--remote-tabs|--bump|--prepare|--smoke|--package|--restage|--client) ;;
  *) echo 'Usage: ./build-seszat.sh [--upstream|--remote-tabs|--bump [version]|--prepare|--smoke|--package|--restage|--client]' >&2; exit 2 ;;
esac
# A patch regenerated from a tree where `patch` left backups would add them to the engine source.
if grep -Eq '^(diff --git|---|\+\+\+) .*\.(orig|rej)$' seszat/standalone.patch; then
  echo 'seszat/standalone.patch touches *.orig or *.rej files. Regenerate it without them.' >&2
  exit 1
fi
case $(uname -s)-$(uname -m) in
  Linux-x86_64) native=linux-x64; sha=(sha256sum) ;;
  Darwin-arm64) native=darwin-arm64; sha=(shasum -a 256) ;;
  *) echo 'Unsupported build platform' >&2; exit 1 ;;
esac
if [[ $mode == --bump ]]; then
  ver=${2-}
  if [[ -z $ver ]]; then
    ver=$(curl --fail --location --silent --show-error --retry 2 \
      https://api.github.com/repos/nostreka/seszat/releases/latest |
      python3 -c 'import json, sys; print(json.load(sys.stdin)["tag_name"].lstrip("v"))')
  else
    ver=${ver#v}
  fi
  if [[ ! $ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Expected Seszat release version X.Y.Z, got: $ver" >&2; exit 2
  fi
  mkdir -p "$lab"
  temp=$(mktemp -d "$lab/.bump.XXXXXXXX")
  trap 'rm -rf -- "$temp"' EXIT
  url="https://github.com/nostreka/seszat/releases/download/v$ver"
  curl --fail --location --silent --show-error --retry 2 -o "$temp/SHA256SUMS" "$url/SHA256SUMS"
  python3 - "$ver" "$temp/SHA256SUMS" <<'PY'
import re, sys
ver, path = sys.argv[1], sys.argv[2]
expected = {
    f"seszat-contracts-{ver}.tgz",
    f"seszat-sdk-{ver}.tgz",
    f"seszat-server-{ver}.tgz",
    f"seszat-{ver}-source.tar.gz",
}
seen = set()
for line in open(path, encoding="utf-8"):
    line = line.strip()
    if not line:
        continue
    m = re.fullmatch(r"([0-9a-f]{64})  (\S+)", line)
    if not m:
        raise SystemExit(f"Unexpected SHA256SUMS line: {line}")
    seen.add(m.group(2))
if seen != expected:
    raise SystemExit(f"Unexpected Seszat release files: {sorted(seen)} != {sorted(expected)}")
PY
  cp "$temp/SHA256SUMS" "$root/seszat/SHA256SUMS"
  python3 - "$root/build-seszat.sh" "$ver" <<'PY'
import re, sys
path, ver = sys.argv[1], sys.argv[2]
text = open(path, encoding="utf-8").read()
updated, count = re.subn(r'^release=[0-9]+\.[0-9]+\.[0-9]+$', f'release={ver}', text, count=1, flags=re.M)
if count != 1:
    raise SystemExit("Could not find release= line in build-seszat.sh")
open(path, "w", encoding="utf-8").write(updated)
PY
  "$root/build-seszat.sh" --upstream
  input_dir=${SESZAT_INPUTS:-upstream}
  mkdir -p "$temp/src"
  tar -xzf "$input_dir/seszat-$ver-source.tar.gz" -C "$temp/src" --strip-components=1
  patch -d "$temp/src" -p1 -F 0 --dry-run < "$root/seszat/standalone.patch" >/dev/null
  sdk=$(sed -n 's|.*"\(@anthropic-ai/claude-agent-sdk\)": "\([0-9.]*\)".*|\1@\2|p' "$temp/src/apps/server/package.json")
  if [[ -z $sdk ]] || ! grep -Fq "\"$sdk\"" "$root/host/src/claude_sdk.rs"; then
    echo "Seszat $ver uses ${sdk:-an unknown Claude Agent SDK}. Update PACKAGES in host/src/claude_sdk.rs." >&2; exit 1
  fi
  echo "Pinned Seszat $ver and verified seszat/standalone.patch applies cleanly."
  exit 0
fi
if [[ -z $mode || $mode == --package || $mode == --restage ]]; then
  revision=${NOSTREKA_REVISION:-}
  if [[ -z $revision && -e .git ]]; then revision=$(git rev-parse --verify HEAD); fi
  if [[ ! $revision =~ ^[0-9a-f]{40}$ ]]; then
    echo 'Expected a 40-character commit ID in NOSTREKA_REVISION.' >&2; exit 1
  fi
fi
key=${SESZAT_TARGET:-$native}
case $key in
  linux-x64|darwin-arm64) ;;
  *) echo 'Expected SESZAT_TARGET linux-x64 or darwin-arm64' >&2; exit 2 ;;
esac
target=$lab/$key
engine=$lab/engine
mkdir -p "$target"
name=nostreka-ai
folder=seszat
if [[ $mode == --client ]]; then name=nostreka-client; folder=$name; fi
stage=$target/$folder
if [[ $key == "$native" ]]; then stage=$root/build/$folder; fi
if [[ -d $stage/.git ]]; then
  echo "Move the previous prototype checkout at $stage aside before building." >&2
  exit 1
fi
export CI=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 COPYFILE_DISABLE=1
input_dir=${SESZAT_INPUTS:-upstream}
unset "${!SESZAT_@}" "${!T3CODE_@}" "${!VITE_@}"
export VITE_PLUS_TELEMETRY_DISABLED=1
read -r _ viewer_archive < client/remote-tabs.sha256
viewer_revision=${viewer_archive#remote-tabs-}
viewer_revision=${viewer_revision%.tar.gz}
[[ $viewer_revision =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid Remote Tabs revision' >&2; exit 1; }
if [[ $mode == --upstream || $mode == --remote-tabs ]]; then
  temp=''
  tasks_temp=''
  viewer_temp=''
  trap 'rm -rf -- "${temp:-}" "${tasks_temp:-}" "${viewer_temp:-}"' EXIT
  # Everything here downloads again, so workspace cleanup may drop it: https://bford.info/cachedir/
  mkdir -p "$input_dir"
  echo 'Signature: 8a477f597d28d172789f06886806bc55' > "$input_dir/CACHEDIR.TAG"
  if [[ $mode == --upstream ]] && ! ([[ -f "$input_dir/SHA256SUMS" ]] && cmp -s seszat/SHA256SUMS "$input_dir/SHA256SUMS" &&
     (cd "$input_dir" && "${sha[@]}" -c "$root/seszat/SHA256SUMS" >/dev/null 2>&1)); then
    url=https://github.com/nostreka/seszat/releases/download/v$release
    temp=$(mktemp -d "$lab/.upstream.XXXXXXXX")
    (
      cd "$temp"
      while read -r _ archive; do
        curl --fail --location --retry 2 -o "$archive" "$url/$archive"
      done < "$root/seszat/SHA256SUMS"
      "${sha[@]}" -c "$root/seszat/SHA256SUMS"
    )
    mkdir -p "$input_dir"
    rm -f "$input_dir"/seszat-*.tgz "$input_dir"/seszat-*-source.tar.gz "$input_dir"/SHA256SUMS
    cp "$temp"/* seszat/SHA256SUMS "$input_dir/"
  fi
  if [[ $mode == --upstream ]] && ! ([[ -f "$input_dir/tasks/SHA256SUMS" ]] && cmp -s tasks/SHA256SUMS "$input_dir/tasks/SHA256SUMS" &&
     (cd "$input_dir/tasks" && "${sha[@]}" -c "$root/tasks/SHA256SUMS" >/dev/null 2>&1)); then
    tasks_url=https://github.com/nostreka/tasks/releases/download/v$tasks_release
    tasks_temp=$(mktemp -d "$lab/.tasks-upstream.XXXXXXXX")
    (
      cd "$tasks_temp"
      while read -r _ archive; do
        curl --fail --location --retry 2 -o "$archive" "$tasks_url/$archive"
      done < "$root/tasks/SHA256SUMS"
      "${sha[@]}" -c "$root/tasks/SHA256SUMS"
    )
    mkdir -p "$input_dir/tasks"
    rm -f "$input_dir/tasks"/ntsk-*.tar.gz "$input_dir/tasks"/tasks-source.tar.gz "$input_dir/tasks"/SHA256SUMS
    cp "$tasks_temp"/* tasks/SHA256SUMS "$input_dir/tasks/"
  fi
  if ! (cd "$input_dir" && "${sha[@]}" -c "$root/client/remote-tabs.sha256" >/dev/null 2>&1); then
    viewer_temp=$(mktemp -d "$lab/.remote-tabs.XXXXXXXX")
    curl --fail --location --retry 2 -o "$viewer_temp/$viewer_archive" \
      "https://codeload.github.com/nostreka/remote-tabs/tar.gz/$viewer_revision"
    (cd "$viewer_temp" && "${sha[@]}" -c "$root/client/remote-tabs.sha256")
    cp "$viewer_temp/$viewer_archive" "$input_dir/"
  fi
  exit 0
fi
if [[ $mode == --client ]]; then
  inputs=$(cd "$input_dir" && pwd -P)
  (cd "$inputs" && grep -E '  seszat-(contracts|sdk)-' "$root/seszat/SHA256SUMS" | "${sha[@]}" -c -)
  deps=seszat/client
  archives=$inputs
elif [[ $mode != --restage ]]; then
  inputs=$(cd "$input_dir" && pwd -P)
  cmp seszat/SHA256SUMS "$inputs/SHA256SUMS"
  (cd "$inputs" && "${sha[@]}" -c "$root/seszat/SHA256SUMS")
  cmp tasks/SHA256SUMS "$inputs/tasks/SHA256SUMS"
  (cd "$inputs/tasks" && "${sha[@]}" -c "$root/tasks/SHA256SUMS")
  if [[ $mode == --smoke ]]; then
    # Exercise the unchanged release in isolation, including its own provider dependencies.
    cd "$lab"
    rm -rf stock; mkdir stock; cd stock
    echo '{"private":true}' > package.json
    npm install --no-fund --no-audit --ignore-scripts --prefer-offline \
      "$inputs"/seszat-{contracts,sdk,server}-"$release".tgz
    export HOME=$PWD/home SESZAT_HOME=$PWD/home/host
    mkdir -p "$SESZAT_HOME"
    node_modules/.bin/seszat --version
    node --input-type=module -e 'import "@seszat/contracts"; import { createSeszatClient } from "@seszat/sdk"'
    exit 0
  fi
  bash seszat/inputs.sh --engine > "$target/engine.sha256"
  if [[ $mode == --prepare ]] ||
     ! [[ -f "$engine/engine.sha256" && -s "$engine/artifacts/seszat-contracts-$release.tgz" &&
          -s "$engine/artifacts/seszat-sdk-$release.tgz" && -s "$engine/artifacts/seszat-server-$release.tgz" ]] ||
     ! cmp -s "$target/engine.sha256" "$engine/engine.sha256"; then
    rm -rf "$engine"; mkdir -p "$engine"
    tar -xzf "$inputs/seszat-$release-source.tar.gz" -C "$engine" --strip-components=1
    (
      cd "$engine"
      patch -p1 -F 0 < "$root/seszat/standalone.patch"
      pnpm install --frozen-lockfile
      if [[ $mode != --prepare ]]; then
        pnpm build
        pnpm run pack
      fi
    )
    if [[ $mode == --prepare ]]; then exit 0; fi
    cp "$target/engine.sha256" "$engine/engine.sha256"
  fi
  deps=seszat/tools
  archives=$engine/artifacts
fi
if [[ $mode != --restage ]]; then
  runtime=$target/$folder-runtime
  rm -rf "$runtime"; mkdir "$runtime"
  cp "$deps"/package{,-lock}.json "$runtime/"
  npm ci --prefix "$runtime" --os "${key%-*}" --cpu "${key#*-}" --ignore-scripts \
    --include=optional --no-fund --no-audit --prefer-offline
  python3 seszat/stage.py "$key" "$release" "$runtime" "$archives" "$mode"
  if [[ $mode != --client ]]; then
    tasks_stage=$(mktemp -d "$target/.tasks-stage.XXXXXXXX")
    tar -xzf "$inputs/tasks/ntsk-$key.tar.gz" -C "$tasks_stage"
    mkdir -p "$runtime/tasks"
    cp "$tasks_stage/ntsk" "$runtime/ntsk"
    chmod 755 "$runtime/ntsk"
    cp "$tasks_stage/LICENSE" "$tasks_stage/NOTICE" "$runtime/tasks/"
    rm -rf "$tasks_stage"
    cp "$target/engine.sha256" "$runtime/"
  fi
  rm -rf "$stage"; mv "$runtime" "$stage"
fi
if [[ $mode == --client ]]; then
  host_bin=nostreka-install
else
  host_bin=nostreka-ai
fi
host_bin_dir=${NOSTREKA_HOST_BIN_DIR:-}
if [[ -z $host_bin_dir ]]; then
  if [[ $key != "$native" ]]; then
    echo "Build $host_bin on $key or set NOSTREKA_HOST_BIN_DIR." >&2; exit 1
  fi
  host_target=${CARGO_TARGET_DIR:-$target/host-target}
  CARGO_TARGET_DIR="$host_target" cargo build --release --locked \
    --manifest-path "$root/host/Cargo.toml" --bin "$host_bin"
  host_bin_dir="$host_target/release"
  python3 host/notices.py "$host_bin_dir"
fi
test -x "$host_bin_dir/$host_bin" || { echo "Missing $host_bin_dir/$host_bin" >&2; exit 1; }
test -s "$host_bin_dir/rust-notices/THIRD_PARTY_NOTICES"
cp -R "$host_bin_dir/rust-notices" "$stage/"
if [[ $mode == --client ]]; then
  mkdir -p "$stage"/{client,shared}
  cp "$host_bin_dir/nostreka-install" "$stage/nostreka-install"
  cp ai-release.mjs "$stage/ai-release.mjs"
  cp "${NOSTREKA_AI_UPDATE_KEY:-updates/nostreka-ai.pub.pem}" "$stage/nostreka-ai.pub.pem"
  cp shared/{seszat,providers,management,answer,remote,notify,media,routes,transport,control,channel,storage-protocol,browser-protocol,dictation,parallel,spaces}.mjs "$stage/shared/"
  bash seszat/inputs.sh --client > "$stage/inputs.sha256"
else
  bash seszat/inputs.sh --engine | cmp - "$stage/engine.sha256" || {
    echo 'Engine inputs changed. Run ./build-seszat.sh --package.' >&2; exit 1
  }
  rm -rf "$stage"/{browser,client,connect,defaults,overlay,shared,storage,tet,web}
  mkdir -p "$stage"/{browser,client,connect,overlay/src/zen/urlbar,shared,storage,tet,web/page}
  if [[ $key == darwin-arm64 ]]; then
    # macOS remembers privacy permissions of a bare binary by path, which changes
    # with every release, but those of an app by its identifier and signature.
    app="Nostreka AI.app/Contents"
    rm -rf "$stage/Nostreka AI.app"
    mkdir -p "$stage/$app"/{MacOS,Resources}
    cp "$host_bin_dir/nostreka-ai" "$stage/$app/MacOS/nostreka-ai"
    cp host/macos/Info.plist "$stage/$app/"
    cp host/macos/AppIcon.icns "$stage/$app/Resources/"
    ln -sfn "$app/MacOS/nostreka-ai" "$stage/nostreka-ai"
  else
    cp "$host_bin_dir/nostreka-ai" "$stage/nostreka-ai"
  fi
  cp ai-release.mjs HOST.md seszat/{COPYING,COPYING.LESSER} "$stage/"
  node ai-release.mjs stage "$stage"
  cp web/*.mjs "$stage/web/"
  cp web/page/* overlay/nostreka/nostreka.svg "$stage/web/page/"
  cp connect/{*.mjs,OWNER.md,README.md} "$stage/connect/"
  if [[ -d defaults ]]; then
    mkdir -p "$stage/defaults"
    cp -R defaults/. "$stage/defaults/"
  fi
  cp overlay/src/zen/urlbar/NostrekaConnect.sys.mjs "$stage/overlay/src/zen/urlbar/"
  cp shared/*.mjs "$stage/shared/"
  cp storage/*.mjs "$stage/storage/"
  cp browser/{broker,main,runtime,worker}.mjs "$stage/browser/"
  cp tet/{*.mjs,LICENSE-Nod,NOTICE} "$stage/tet/"
  cat > "$stage/NOTICE" <<EOF
Nostreka AI revision: $revision
Corresponding source archive: nostreka-ai-$revision-source.tar
Download the source archive alongside this release at
https://github.com/nostreka/nostreka/releases

Nostreka AI uses @breezystack/lamejs 1.2.7 under the GNU LGPL version 3.
See COPYING and COPYING.LESSER. To use a modified, compatible build, replace
the compiled files in node_modules/@breezystack/lamejs/ and restart the host.
The library source is in upstream/lamejs-1.2.7.tar.gz in the source archive.

Nostreka AI bundles Nostreka Tasks (ntsk) under the MIT License.
See tasks/LICENSE and tasks/NOTICE. The source archive is in
upstream/tasks-source.tar.gz in the source archive.

See LICENSE, T3-LICENSE, LICENSE-Node, rust-notices/, client/NOTICES, tet/NOTICE,
tet/LICENSE-Nod, tasks/LICENSE, tasks/NOTICE and the licenses in each package.
EOF
  bash seszat/inputs.sh > "$stage/inputs.sha256"
fi
cp LICENSE TRADEMARK.md seszat/T3-LICENSE "$stage/"
# The npm tarball includes the libwebrtc notices but omits werift’s own license.
cp seszat/werift-LICENSE "$stage/node_modules/werift/LICENSE"
cp client/*.mjs "$stage/client/"
mkdir -p "$stage/client/t3"
cp client/t3/*.mjs "$stage/client/t3/"
client_lock_sum=$("${sha[@]}" client/package-lock.json | awk '{print $1}')
if [[ ! -d client/node_modules || "$(cat client/node_modules/.ci-lock.sha256 2>/dev/null || true)" != "$client_lock_sum" ]]; then
  npm ci --prefix client --ignore-scripts --include=optional --no-fund --no-audit --prefer-offline
  printf '%s\n' "$client_lock_sum" > client/node_modules/.ci-lock.sha256
fi
(cd "$input_dir" && "${sha[@]}" -c "$root/client/remote-tabs.sha256")
viewer=$(mktemp -d "$lab/.viewer.XXXXXXXX")
trap 'rm -rf -- "$viewer"' EXIT
tar -xzf "$input_dir/$viewer_archive" -C "$viewer" --strip-components=1
node client/build-view.js "$stage/client/view" "$viewer/remote_tabs/static" "$viewer_revision"
if [[ $mode != --client ]]; then
  {
    printf 'Nostreka AI web client · Mozilla Public License 2.0\n'
    printf 'Source for this build: https://github.com/nostreka/nostreka/archive/%s.tar.gz\n\n' "$revision"
    cat LICENSE
    printf '\n\nThird-party software and fonts\n\n'
    cat "$stage/client/NOTICES"
  } > "$stage/client/NOTICES.txt"
  mv "$stage/client/NOTICES.txt" "$stage/client/NOTICES"
fi
echo "Staged $stage"
if [[ -z $mode ]]; then exit 0; fi
test -x "$stage/node"
for file in client/{main,workspace,transcript}.mjs client/view/{index.html,app.js,view.css,preview.html,gecko.html} \
    client/NOTICES shared/{seszat,providers,management,answer,remote,notify,media,routes,transport,control,channel}.mjs node_modules/@seszat/{sdk,contracts}/package.json; do
  test -s "$stage/$file" || { echo "Missing $file" >&2; exit 1; }
done
if [[ $mode == --client ]]; then
  test -x "$stage/nostreka-install"
  test -s "$stage/ai-release.mjs"
  test -s "$stage/nostreka-ai.pub.pem"
else
  test -x "$stage/nostreka-ai"
  test -x "$stage/ntsk"
  for file in tasks/{LICENSE,NOTICE} web/main.mjs web/page/{index.html,portal.js,exchange.js} browser/{broker,main,runtime,worker}.mjs connect/{owner.mjs,directory.mjs,gecko.mjs,OWNER.md} overlay/src/zen/urlbar/NostrekaConnect.sys.mjs \
      shared/{host-grant,library-parser,library-store,git-sources,owner-library}.mjs tet/{main,tasks,devices,library-main}.mjs node_modules/@seszat/server/dist/bin.mjs; do
    test -s "$stage/$file" || { echo "Missing $file" >&2; exit 1; }
  done
fi
out=$root/build/archives
mkdir -p "$out"
file="$name-$key.tar.gz"
python3 - "$stage" "$target/$file" "$name" <<'PY'
import gzip
import sys
import tarfile

# The browser pins the archive digest. Exclude the builder's name, umask and clock.
def release_entry(entry):
    entry.uid = entry.gid = entry.mtime = 0
    entry.uname = entry.gname = ''
    entry.mode = 0o755 if entry.isdir() or entry.mode & 0o111 else 0o644
    return entry

with gzip.GzipFile(sys.argv[2], 'wb', compresslevel=4, mtime=0) as stream:
    with tarfile.open(fileobj=stream, mode='w') as archive:
        archive.add(sys.argv[1], arcname=sys.argv[3], filter=release_entry)
PY
mv "$target/$file" "$out/$file"
cd "$out"
"${sha[@]}" "$file" > "$file.sha256"
echo "Built $out/$file"

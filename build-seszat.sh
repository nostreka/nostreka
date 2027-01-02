#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# --upstream downloads the pinned Seszat, Tasks and Remote Tabs sources and packages.
# --remote-tabs downloads only Remote Tabs, which the desktop browser needs.
# --bump [version] pins the latest (or specified) Seszat release and verifies standalone.patch.
# --bump-tasks [version] pins the latest (or specified) Tasks release.
# SESZAT_TARGET=darwin-arm64 cross-stages a Mac runtime on Linux.
set -euo pipefail
unset CDPATH
# npm ci rejects a --prefix that goes through a symlink, so use the physical path.
cd -P "$(dirname "$0")"
root=$PWD
release=1.2.108
release_commit=cac6fb728cd35b88f7ac694ac148bf91ed6437eb
tasks_release=0.2.4
tasks_commit=add60a7e6578d064505c935f14659d08adcc5b21
lab=$root/build/packlab
mode=${1-}
case "$mode" in
  ''|--upstream|--remote-tabs|--bump|--bump-tasks|--prepare|--smoke|--package|--restage|--client) ;;
  *) echo 'Usage: ./build-seszat.sh [--upstream|--remote-tabs|--bump [version]|--bump-tasks [version]|--prepare|--smoke|--package|--restage|--client]' >&2; exit 2 ;;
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
resolve_github_tag_commit() {
  local repo=$1 tag=$2
  python3 - "$repo" "$tag" <<'PY'
import json, os, re, sys, urllib.request

repo, tag = sys.argv[1], sys.argv[2]
token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")

def get_json(url):
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "nostreka-build-seszat"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp)

data = get_json(f"https://api.github.com/repos/{repo}/git/ref/tags/{tag}")
obj = data.get("object") or {}
for _ in range(5):
    kind = obj.get("type")
    if kind == "commit":
        sha = obj.get("sha", "")
        if not re.fullmatch(r"[0-9a-f]{40}", sha):
            raise SystemExit(f"Invalid commit SHA for {repo}@{tag}: {sha}")
        print(sha)
        raise SystemExit(0)
    if kind == "tag" and obj.get("url"):
        obj = (get_json(obj["url"]) or {}).get("object") or {}
        continue
    break
raise SystemExit(f"Could not resolve commit for {repo}@{tag}")
PY
}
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
  commit=$(resolve_github_tag_commit nostreka/seszat "v$ver")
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
  python3 - "$root/build-seszat.sh" "$ver" "$commit" <<'PY'
import re, sys
path, ver, commit = sys.argv[1], sys.argv[2], sys.argv[3]
text = open(path, encoding="utf-8").read()
updated, count = re.subn(r'^release=[0-9]+\.[0-9]+\.[0-9]+$', f'release={ver}', text, count=1, flags=re.M)
if count != 1:
    raise SystemExit("Could not find release= line in build-seszat.sh")
updated, count = re.subn(r'^release_commit=[0-9a-f]{40}$', f'release_commit={commit}', updated, count=1, flags=re.M)
if count != 1:
    raise SystemExit("Could not find release_commit= line in build-seszat.sh")
open(path, "w", encoding="utf-8").write(updated)
PY
  "$root/build-seszat.sh" --upstream
  input_dir=${SESZAT_INPUTS:-upstream}
  input_dir=$(python3 seszat/cache.py path "$input_dir" seszat/SHA256SUMS)
  mkdir -p "$temp/src"
  tar -xzf "$input_dir/seszat-$ver-source.tar.gz" -C "$temp/src" --strip-components=1
  patch -d "$temp/src" -p1 -F 0 --dry-run < "$root/seszat/standalone.patch" >/dev/null
  sdk=$(sed -n 's|.*"\(@anthropic-ai/claude-agent-sdk\)": "\([0-9.]*\)".*|\1@\2|p' "$temp/src/apps/server/package.json")
  if [[ -z $sdk ]] || ! grep -Fq "\"$sdk\"" "$root/host/src/claude_sdk.rs"; then
    echo "Seszat $ver uses ${sdk:-an unknown Claude Agent SDK}. Update PACKAGES in host/src/claude_sdk.rs." >&2; exit 1
  fi
  echo "Pinned Seszat $ver ($commit) and verified seszat/standalone.patch applies cleanly."
  exit 0
fi
if [[ $mode == --bump-tasks ]]; then
  ver=${2-}
  if [[ -z $ver ]]; then
    ver=$(curl --fail --location --silent --show-error --retry 2 \
      https://api.github.com/repos/nostreka/tasks/releases/latest |
      python3 -c 'import json, sys; print(json.load(sys.stdin)["tag_name"].lstrip("v"))')
  else
    ver=${ver#v}
  fi
  if [[ ! $ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Expected Tasks release version X.Y.Z, got: $ver" >&2; exit 2
  fi
  commit=$(resolve_github_tag_commit nostreka/tasks "v$ver")
  mkdir -p "$lab"
  temp=$(mktemp -d "$lab/.bump-tasks.XXXXXXXX")
  trap 'rm -rf -- "$temp"' EXIT
  url="https://github.com/nostreka/tasks/releases/download/v$ver"
  curl --fail --location --silent --show-error --retry 2 -o "$temp/SHA256SUMS" "$url/SHA256SUMS"
  python3 - "$temp/SHA256SUMS" <<'PY'
import re, sys
path = sys.argv[1]
expected = {
    "ntsk-linux-x64.tar.gz",
    "ntsk-darwin-arm64.tar.gz",
    "tasks-source.tar.gz",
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
    raise SystemExit(f"Unexpected Tasks release files: {sorted(seen)} != {sorted(expected)}")
PY
  cp "$temp/SHA256SUMS" "$root/tasks/SHA256SUMS"
  python3 - "$root/build-seszat.sh" "$ver" "$commit" <<'PY'
import re, sys
path, ver, commit = sys.argv[1], sys.argv[2], sys.argv[3]
text = open(path, encoding="utf-8").read()
updated, count = re.subn(r'^tasks_release=[0-9]+\.[0-9]+\.[0-9]+$', f'tasks_release={ver}', text, count=1, flags=re.M)
if count != 1:
    raise SystemExit("Could not find tasks_release= line in build-seszat.sh")
updated, count = re.subn(r'^tasks_commit=[0-9a-f]{40}$', f'tasks_commit={commit}', updated, count=1, flags=re.M)
if count != 1:
    raise SystemExit("Could not find tasks_commit= line in build-seszat.sh")
open(path, "w", encoding="utf-8").write(updated)
PY
  "$root/build-seszat.sh" --upstream
  echo "Pinned Tasks $ver ($commit)."
  exit 0
fi
if [[ -z $mode || $mode == --package || $mode == --restage ]]; then
  revision=${NOSTREKA_REVISION:-}
  if [[ -z $revision && -e .git ]]; then revision=$(git rev-parse --verify HEAD); fi
  if [[ ! $revision =~ ^[0-9a-f]{40}$ ]]; then
    echo 'Expected a 40-character commit ID in NOSTREKA_REVISION.' >&2; exit 1
  fi
  if [[ ! $release_commit =~ ^[0-9a-f]{40}$ ]]; then
    echo 'Expected a 40-character commit ID in release_commit.' >&2; exit 1
  fi
  if [[ ! $tasks_commit =~ ^[0-9a-f]{40}$ ]]; then
    echo 'Expected a 40-character commit ID in tasks_commit.' >&2; exit 1
  fi
fi
key=${SESZAT_TARGET:-$native}
case $key in
  linux-x64|darwin-arm64) ;;
  *) echo 'Expected SESZAT_TARGET linux-x64 or darwin-arm64' >&2; exit 2 ;;
esac
target=$lab/$key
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
  mkdir -p "$input_dir"
  if [[ $input_dir == upstream ]]; then
    echo 'Signature: 8a477f597d28d172789f06886806bc55' > "$input_dir/CACHEDIR.TAG"
  fi
  if [[ $mode == --upstream ]]; then
    python3 seszat/cache.py download "$input_dir" seszat/SHA256SUMS \
      "https://github.com/nostreka/seszat/releases/download/v$release"
    python3 seszat/cache.py download "$input_dir/tasks" tasks/SHA256SUMS \
      "https://github.com/nostreka/tasks/releases/download/v$tasks_release"
  fi
  python3 seszat/cache.py download "$input_dir" client/remote-tabs.sha256 \
    "https://codeload.github.com/nostreka/remote-tabs/tar.gz/$viewer_revision"
  exit 0
fi

# One checkout owns one client/node_modules and one published runtime per target.
exec 9>"$lab/stage.lock"
python3 -c 'import fcntl; fcntl.flock(9, fcntl.LOCK_EX)'
work=$(mktemp -d "$target/.stage.XXXXXXXX")
published=$stage
cleanup() {
  if [[ -d $work/previous && ! -e $published ]]; then mv "$work/previous" "$published"; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
stage=$work/$folder
engine_inputs() {
  SESZAT_TARGET=$key bash seszat/inputs.sh --engine
}
if [[ $mode == --restage ]]; then
  engine_inputs | cmp - "$published/engine.sha256" || {
    echo 'Engine inputs changed. Run ./build-seszat.sh --package.' >&2; exit 1
  }
  if [[ $native == darwin-* ]]; then
    cp -cR "$published" "$stage"
  else
    cp -R --reflink=auto "$published" "$stage"
  fi
else
  inputs=$(python3 seszat/cache.py path "$input_dir" seszat/SHA256SUMS)
fi
if [[ $mode == --client ]]; then
  (cd "$inputs" && grep -E '  seszat-(contracts|sdk)-' "$root/seszat/SHA256SUMS" | "${sha[@]}" -c -)
  deps=seszat/client
  archives=$inputs
elif [[ $mode != --restage ]]; then
  cmp seszat/SHA256SUMS "$inputs/SHA256SUMS"
  (cd "$inputs" && "${sha[@]}" -c "$root/seszat/SHA256SUMS")
  tasks=$(python3 seszat/cache.py path "$input_dir/tasks" tasks/SHA256SUMS)
  cmp tasks/SHA256SUMS "$tasks/SHA256SUMS"
  (cd "$tasks" && "${sha[@]}" -c "$root/tasks/SHA256SUMS")
  if [[ $mode == --smoke ]]; then
    # Exercise the unchanged release in isolation, including its own provider dependencies.
    cd "$work"
    echo '{"private":true}' > package.json
    npm install --no-fund --no-audit --ignore-scripts --prefer-offline \
      "$inputs"/seszat-{contracts,sdk,server}-"$release".tgz
    export HOME=$PWD/home SESZAT_HOME=$PWD/home/host
    mkdir -p "$SESZAT_HOME"
    node_modules/.bin/seszat --version
    node --input-type=module -e 'import "@seszat/contracts"; import { createSeszatClient } from "@seszat/sdk"'
    exit 0
  fi
  source_archive=$inputs/seszat-$release-source.tar.gz
  if [[ $mode == --prepare ]]; then
    mkdir "$work/engine"
    python3 seszat/cache.py prepare "$work/engine" "$source_archive"
    rm -rf "$lab/engine"
    mv "$work/engine" "$lab/engine"
    exit 0
  fi
  deps=seszat/tools
fi
if [[ $mode != --restage ]]; then
  mkdir "$stage"
  cp "$deps"/package{,-lock}.json "$stage/"
  npm ci --prefix "$stage" --os "${key%-*}" --cpu "${key#*-}" --ignore-scripts \
    --include=optional --no-fund --no-audit --prefer-offline
  if [[ $mode == --client ]]; then
    python3 seszat/stage.py "$key" "$release" "$stage" "$archives" "$mode"
  else
    engine_inputs > "$stage/engine.sha256"
    python3 seszat/cache.py packages "$source_archive" "$key" "$release" "$stage"
    tasks_stage=$work/tasks
    mkdir "$tasks_stage"
    tar -xzf "$tasks/ntsk-$key.tar.gz" -C "$tasks_stage"
    mkdir -p "$stage/tasks"
    cp "$tasks_stage/ntsk" "$stage/ntsk"
    chmod 755 "$stage/ntsk"
    cp "$tasks_stage/LICENSE" "$tasks_stage/NOTICE" "$stage/tasks/"
  fi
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
  node seszat/changes.mjs "$stage"
  cp shared/{seszat,providers,management,answer,remote,notify,media,routes,transport,traffic,control,channel,direct-tcp,storage-protocol,browser-protocol,dictation,parallel,spaces,file-ref}.mjs "$stage/shared/"
  bash seszat/inputs.sh --client > "$stage/inputs.sha256"
else
  engine_inputs | cmp - "$stage/engine.sha256" || {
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
  NOSTREKA_REVISION="$revision" node ai-release.mjs stage "$stage"
  node seszat/changes.mjs "$stage" "$release" "$tasks_release"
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
  cp browser/{broker,main,onepassword,onepassword-read,runtime,worker}.mjs "$stage/browser/"
  cp tet/{*.mjs,LICENSE-Nod,NOTICE} "$stage/tet/"
  # Neither npm tarball includes the license of its repository.
  for package in sdk sdk-core; do cp seszat/1password-LICENSE "$stage/node_modules/@1password/$package/LICENSE"; done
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
viewer=$work/viewer
mkdir "$viewer"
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
test -x "$stage/node"
for file in client/{main,workspace,transcript}.mjs client/view/{index.html,app.js,view.css,preview.html,gecko.html} \
    client/NOTICES shared/{seszat,providers,management,answer,remote,notify,media,routes,transport,traffic,control,channel,direct-tcp}.mjs node_modules/@seszat/{sdk,contracts}/package.json; do
  test -s "$stage/$file" || { echo "Missing $file" >&2; exit 1; }
done
if [[ $mode == --client ]]; then
  test -x "$stage/nostreka-install"
  test -s "$stage/ai-release.mjs"
  test -s "$stage/nostreka-ai.pub.pem"
else
  test -x "$stage/nostreka-ai"
  test -x "$stage/ntsk"
  for file in tasks/{LICENSE,NOTICE} web/main.mjs web/page/{index.html,portal.js,exchange.js} browser/{broker,main,onepassword,onepassword-read,runtime,worker}.mjs node_modules/@1password/{sdk/dist/sdk.js,sdk-core/nodejs/core_bg.wasm} connect/{owner.mjs,directory.mjs,gecko.mjs,OWNER.md} overlay/src/zen/urlbar/NostrekaConnect.sys.mjs \
      shared/{host-grant,library-parser,library-store,git-sources,owner-library}.mjs tet/{main,tasks,devices,library-main}.mjs node_modules/@seszat/server/dist/bin.mjs; do
    test -s "$stage/$file" || { echo "Missing $file" >&2; exit 1; }
  done
fi
if [[ -e $published ]]; then mv "$published" "$work/previous"; fi
mv "$stage" "$published"
stage=$published
echo "Staged $stage"
if [[ $mode == --restage ]]; then echo 'Run ./build-seszat.sh --package to update the archive.'; fi
if [[ -z $mode || $mode == --restage ]]; then exit 0; fi
out=$root/build/archives
mkdir -p "$out"
file="$name-$key.tar.gz"
python3 - "$stage" "$work/$file" "$name" <<'PY'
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
(cd "$work" && "${sha[@]}" "$file" > "$file.sha256")
mv "$work/$file" "$work/$file.sha256" "$out/"
echo "Built $out/$file"

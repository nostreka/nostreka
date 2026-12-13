#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail

cd "$(dirname "$0")"
case "${1-}" in
  ""|--prepare|--package) ;;
  *) echo "Usage: ./build-seszat.sh [--prepare|--package]" >&2; exit 2 ;;
esac
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    node_package=node-linux-x64; key=linux-x64; platform=linux
    sha=(sha256sum)
    node_sha=60d8c15fd5297c82b93afb606a1031a05abff9d2b7d00dc7db1a280198a774bb ;;
  Darwin-arm64)
    node_package=node-bin-darwin-arm64; key=darwin-arm64; platform=mac
    sha=(shasum -a 256)
    node_sha=dd4bddbcbdb164dad81b35c610223711f43b3ff77c6c93115eb1dfa54aed1c13 ;;
  *) echo "Unsupported build platform" >&2; exit 1 ;;
esac

revision=$(cat seszat/t3.rev)
[[ "$revision" =~ ^[0-9a-f]{40}$ ]]
root=$PWD
inputs=$(bash seszat/inputs.sh)
src="$root/build/seszat"
if [[ ! -d "$src/.git" ]]; then
  git init -q "$src"
fi
if ! git -C "$src" rev-parse --verify --quiet HEAD >/dev/null; then
  git -C "$src" fetch --no-tags --depth=1 https://github.com/pingdotgg/t3code.git "$revision"
  git -C "$src" checkout --quiet --detach "$revision"
fi
[[ "$(git -C "$src" rev-parse HEAD)" == "$revision" ]] || {
  echo "Unexpected T3 revision in $src. Move this checkout aside and retry." >&2
  exit 1
}
for patch in "$PWD"/seszat/*.patch; do
  if ! git -C "$src" apply --reverse --check "$patch" 2>/dev/null; then
    git -C "$src" apply "$patch"
  fi
done

# Match the pinned T3 toolchain without changing the user's Node installation.
tools="$PWD/build/node-tools"
mkdir -p "$tools"
cp seszat/tools/package{,-lock}.json "$tools/"
npm ci --prefix "$tools" --no-fund --no-audit --ignore-scripts --include=optional
node_dir="$tools/node_modules/$node_package/bin"
# The standalone host embeds this executable. Compare it with bin/node from
# the corresponding official nodejs.org release before using it.
echo "$node_sha  $node_dir/node" | "${sha[@]}" -c -
test -x "$tools/node_modules/@pnpm/exe.$key/pnpm"
export PATH="$node_dir:$tools/node_modules/.bin:$src/node_modules/.bin:$PATH"
# Build a local host, independent of any parent T3 development environment.
unset "${!T3CODE_@}" "${!VITE_@}" APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER
export APP_VERSION="0.1.16+nostreka.${revision:0:10}"
export CI=1 VITE_PLUS_TELEMETRY_DISABLED=1 HUSKY=0
export ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
cd "$src"
pnpm --filter "t3..." --filter "@t3tools/web..." --filter "@t3tools/monorepo" \
  --filter "@t3tools/scripts..." install --frozen-lockfile
if [[ "${1-}" == --prepare ]]; then
  exit 0
fi
pnpm --filter @t3tools/web run build
(cd apps/server && node --run build:bundle)
# Ship the conversation view with our own icon and no upstream app links or manifest.
client=apps/server/dist/client
mkdir -p "$client"
cp -R apps/web/dist/{assets,index.html,epub-preview.html,third-party-licenses.json} "$client/"
cp "$root/overlay/nostreka/nostreka.svg" "$client/"
test -s apps/server/dist/bin.mjs
test -s apps/server/dist/client/index.html
{
  echo '#!/usr/bin/env bash'
  printf 'exec %q %q "$@"\n' "$node_dir/node" "$src/apps/server/dist/bin.mjs"
} > t3
chmod +x t3
echo "Built $src/t3"

if [[ "${1-}" == --package ]]; then
  node apps/server/scripts/cli.ts build-exe
  cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml
  python3 "$root/seszat/notices.py" "$tools/node_modules/$node_package" "$client/third-party-licenses.json"
  monitor="apps/server/dist/resource-monitor/$key"
  mkdir -p "$monitor"
  cp native/resource-monitor/target/release/t3-resource-monitor "$monitor/"
  printf '%s\n' "$inputs" > "$monitor/../inputs.sha256"
  output="$root/build/archives"
  node scripts/build-cli-archive.ts --platform "$platform" --arch "${key#*-}" \
    --system-libatomic --version "$APP_VERSION" --output-dir "$output"
  mv "$output/t3-$APP_VERSION-$key.tar.gz" "$output/seszat-$key.tar.gz"
fi

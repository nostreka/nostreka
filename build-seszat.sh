#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail

cd "$(dirname "$0")"
case "${1-}" in
  ""|--prepare) ;;
  *) echo "Usage: ./build-seszat.sh [--prepare]" >&2; exit 2 ;;
esac
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) node_package=node-linux-x64 ;;
  Darwin-arm64) node_package=node-bin-darwin-arm64 ;;
  *) echo "Unsupported build platform" >&2; exit 1 ;;
esac

revision=$(cat seszat/t3.rev)
[[ "$revision" =~ ^[0-9a-f]{40}$ ]]
src="$PWD/build/seszat"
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
npm install --prefix "$tools" --no-fund --no-audit --ignore-scripts --no-save \
  "$node_package@26.14.0" pnpm@12.26.0
node_dir="$tools/node_modules/$node_package/bin"
export PATH="$node_dir:$tools/node_modules/.bin:$PATH"
export CI=1 VITE_PLUS_TELEMETRY_DISABLED=1 HUSKY=0
export ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
cd "$src"
pnpm --filter "t3..." --filter "@t3tools/web..." --filter "@t3tools/monorepo" \
  --filter "@t3tools/scripts..." install --frozen-lockfile
if [[ "${1-}" == --prepare ]]; then
  exit 0
fi
pnpm --filter @t3tools/web run build
(cd apps/server && node scripts/cli.ts build)
test -s apps/server/dist/bin.mjs
test -s apps/server/dist/client/index.html
{
  echo '#!/usr/bin/env bash'
  printf 'exec %q %q "$@"\n' "$node_dir/node" "$src/apps/server/dist/bin.mjs"
} > t3
chmod +x t3
echo "Built $src/t3"

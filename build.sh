#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail

cd "$(dirname "$0")"
if [[ -n ${MOZ_BUILD_DATE-} && ! $MOZ_BUILD_DATE =~ ^[0-9]{14}$ ]]; then
  echo "Use a UTC build ID (YYYYMMDDhhmmss) for MOZ_BUILD_DATE." >&2
  exit 1
fi
if [[ -n ${NOSTREKA_JOBS-} && ! $NOSTREKA_JOBS =~ ^[1-9][0-9]*$ ]]; then
  echo "Use a positive integer for NOSTREKA_JOBS." >&2
  exit 1
fi
case "${1-}" in
  ""|--prepare|--test) ;;
  *) echo "Usage: ./build.sh [--prepare|--test]" >&2; exit 2 ;;
esac

update_args=()
if [[ -n ${NOSTREKA_UPDATE_BASE_URL-} || -n ${NOSTREKA_UPDATE_CERT-} ]]; then
  [[ -n ${NOSTREKA_UPDATE_BASE_URL-} && ${NOSTREKA_UPDATE_CERT-} == /* && -f $NOSTREKA_UPDATE_CERT ]] || {
    echo "Set NOSTREKA_UPDATE_BASE_URL and an absolute NOSTREKA_UPDATE_CERT file together." >&2
    exit 1
  }
  update_args=(-e "NOSTREKA_UPDATE_BASE_URL=$NOSTREKA_UPDATE_BASE_URL"
    -e NOSTREKA_UPDATE_CERT=/update.der
    -e "NOSTREKA_UPDATE_CHANNEL=${NOSTREKA_UPDATE_CHANNEL-}"
    -v "$NOSTREKA_UPDATE_CERT:/update.der:ro")
elif [[ -n ${NOSTREKA_UPDATE_CHANNEL-} && $NOSTREKA_UPDATE_CHANNEL != nostreka ]]; then
  echo "Set NOSTREKA_UPDATE_BASE_URL and NOSTREKA_UPDATE_CERT when using a custom NOSTREKA_UPDATE_CHANNEL." >&2
  exit 1
fi

python3 test/patch-counts.py

revision=$(cat zen.rev)
[[ "$revision" =~ ^[0-9a-f]{40}$ ]]
zen="$PWD/build/zen-$revision"
if [[ ${1-} == --test && ! -x $zen/engine/obj-nostreka/dist/bin/nostreka ]]; then
  echo "Run ./build.sh before ./build.sh --test." >&2
  exit 1
fi
icons=browser/themes/shared/zen-icons
manifest="overlay/src/$icons/jar.inc.mn"
if [[ ! -s $manifest ]] || grep -Eq '/(nucleo|sf)/' "$manifest"; then
  echo "Expected the replacement browser icon manifest in $manifest" >&2
  exit 1
fi
archive="upstream/zen-$revision.tar.gz"
expected=$revision
if [[ ! -e .git && -f $archive ]]; then
  # Surfer needs a Git HEAD even when rebuilding from the source distribution.
  if [[ ! -e $zen ]]; then
    # Drain gzip after Git reads the archive header (pipefail).
    [[ $(gzip -dc "$archive" | { git get-tar-commit-id; cat >/dev/null; }) == "$revision" ]] || {
      echo "Unexpected Zen revision in $archive" >&2
      exit 1
    }
    mkdir -p build
    tar -xzf "$archive" -C build "zen-$revision"
    git init -q "$zen"
    git -C "$zen" add -f .
    git -C "$zen" -c user.name=Builder -c user.email=build@example.invalid \
      -c commit.gpgsign=false commit -qm "Import filtered Zen sources from $revision"
    git -C "$zen" update-ref "refs/nostreka/source/$revision" HEAD
  fi
  expected=$(git -C "$zen" rev-parse --verify "refs/nostreka/source/$revision")
else
  if [[ ! -d "$zen/.git" ]]; then
    git init -q "$zen"
  fi
  if ! git -C "$zen" rev-parse --verify --quiet HEAD >/dev/null; then
    if [[ -n ${NOSTREKA_BUILD_CACHE:-} ]]; then
      python3 seszat/cache.py zen "$zen" "$revision"
    else
      git -C "$zen" fetch --no-tags --depth=1 https://github.com/zen-browser/desktop.git "$revision"
    fi
    git -C "$zen" checkout --quiet --detach "$revision"
  fi
fi
[[ "$(git -C "$zen" rev-parse HEAD)" == "$expected" ]] || {
  echo "Unexpected Zen revision in $zen" >&2
  exit 1
}
"$PWD/overlay/nostreka/restore.sh" "$zen"
# Mozilla's own Polish texts, at the firefox-l10n commit that this Zen revision pins.
l10n=$(cat "$zen/build/firefox-cache/l10n-last-commit-hash")
[[ "$l10n" =~ ^[0-9a-f]{40}$ ]]
polish="upstream/firefox-l10n-pl-$l10n.tar.gz"
if [[ ! -e .git && -f $polish ]]; then
  [[ $(gzip -dc "$polish" | { git get-tar-commit-id; cat >/dev/null; }) == "$l10n" ]] || {
    echo "Unexpected firefox-l10n revision in $polish" >&2
    exit 1
  }
  tar -xzf "$polish" -C "$zen/locales"
else
  mozilla="$PWD/build/firefox-l10n"
  if [[ $(git -C "$mozilla" rev-parse --verify --quiet HEAD 2>/dev/null) != "$l10n" ]]; then
    git init -q "$mozilla"
    git -C "$mozilla" sparse-checkout set pl
    git -C "$mozilla" fetch --quiet --no-tags --depth=1 --filter=blob:none \
      https://github.com/mozilla-l10n/firefox-l10n.git "$l10n"
    git -C "$mozilla" checkout --quiet --force --detach "$l10n"
  fi
  # Take the files from the commit itself. Git checks every object against its hash.
  git -C "$mozilla" archive "$l10n" pl | tar -xf - -C "$zen/locales"
fi
# Keep the originals in Git only. Surfer links every non-patch file under src/.
git -C "$zen" sparse-checkout set --no-cone '/*' "!/src/$icons/nucleo/*.svg" "!/src/$icons/sf/*.svg"
for svg in "$zen"/{src,engine}/"$icons"/{nucleo,sf}/*.svg; do
  if [[ $svg == "$zen/engine/"* && -L $svg ]]; then
    unlink "$svg"
  elif [[ -e $svg || -L $svg ]]; then
    echo "Unexpected local icon in the generated tree: $svg" >&2
    exit 1
  fi
done
git -C "$zen" apply "$PWD"/patches/*.patch
cp -R overlay/. "$zen/"
# Package the inline web landscape as a standalone chrome image.
horizon="$zen/src/zen/images/nostreka-horizon.svg"
sed -n '/<svg id="nostreka-horizon"/,/<\/svg>/ {
  s/id="nostreka-horizon"/color-scheme="light dark"/
  p
}' web/page/index.html > "$horizon"
grep -q '</svg>' "$horizon"
# Package the same editor as the web client, with a chrome-only broker bridge.
cp client/view/integration.js "$zen/src/zen/urlbar/NostrekaIntegration.sys.mjs"
cp client/view/{integrations,usage,computer-settings,mcp-servers,scheduled-tasks,threads-storage,dictation}.css "$zen/src/zen/migration/"
cp client/view/{ui,integrations,sign-ins,usage,usage-data,computer-settings,mcp-servers,scheduled-tasks,threads-storage,permission-modes,dictation-setup,tet-model,tet-settings,memory,guidance,guidance-data,guidance-session,guidance-git}.js "$zen/src/zen/migration/"
# A tab shared from this browser runs the page script of remote tabs. An agent works the same way in both.
./build-seszat.sh --remote-tabs
read -r _ remote_tabs < client/remote-tabs.sha256
{
  echo 'function pageScript() {'
  # Desktop tabs have no worker watching paints. Agents see the whole page.
  tar -xzOf "${SESZAT_INPUTS:-upstream}/$remote_tabs" "${remote_tabs%.tar.gz}/remote_tabs/play.js" |
    sed 's/^const { remoteTabs: motion } = Cu.getGlobalForObject(Services)$/const motion = { moving: () => false }/'
  for file in map text login menu grab kept controls; do
    tar -xzOf "${SESZAT_INPUTS:-upstream}/$remote_tabs" "${remote_tabs%.tar.gz}/remote_tabs/$file.js"
  done
  echo '}'
} > "$zen/src/zen/urlbar/NostrekaPageScript.js"
grep -Fqx "const motion = { moving: () => false }" "$zen/src/zen/urlbar/NostrekaPageScript.js"
cp docs/assets/fonts/{SchibstedGrotesk-Latin.woff2,OFL.txt} "$zen/src/zen/migration/"
echo "Prepared $zen"
if [[ "${1-}" == --prepare ]]; then
  exit 0
fi

mkdir -p "build/home/.mozbuild-$revision"
docker build -t nostreka-build:local - < Dockerfile
browser_revision=${NOSTREKA_REVISION:-$(git rev-parse --verify HEAD)}
docker run --rm --init --user "$(id -u):$(id -g)" \
  "${update_args[@]}" \
  -e MOZ_BUILD_DATE \
  -e NOSTREKA_JOBS \
  -e "NOSTREKA_DISABLE_LTO=${NOSTREKA_DISABLE_LTO-}" \
  -e "ZEN_DISABLE_LTO=${ZEN_DISABLE_LTO-}" \
  -e NOSTREKA_REVISION="$browser_revision" \
  -e MOZBUILD_STATE_PATH="/home/dev/.mozbuild-$revision" \
  -v "$zen:/src" -v "$PWD/build/home:/home/dev" \
  -v "$PWD/build-linux.sh:/build-linux.sh:ro" \
  nostreka-build:local bash /build-linux.sh "$@"
if [[ ${1-} == --test ]]; then
  exit 0
fi

image="$zen/engine/obj-nostreka/dist/nostreka"
if [[ -n ${NOSTREKA_UPDATE_BASE_URL-} ]]; then
  NOSTREKA_REVISION="$browser_revision" python3 -B updates/check-build.py "$image" "$NOSTREKA_UPDATE_CERT"
fi
echo "Run $image/nostreka"

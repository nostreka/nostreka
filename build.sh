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
  update_args=(-e NOSTREKA_UPDATE_BASE_URL -e NOSTREKA_UPDATE_CERT=/update.der
    -v "$NOSTREKA_UPDATE_CERT:/update.der:ro")
fi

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
    git -C "$zen" fetch --no-tags --depth=1 https://github.com/zen-browser/desktop.git "$revision"
    git -C "$zen" checkout --quiet --detach "$revision"
  fi
fi
[[ "$(git -C "$zen" rev-parse HEAD)" == "$expected" ]] || {
  echo "Unexpected Zen revision in $zen" >&2
  exit 1
}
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
for patch in "$PWD"/patches/*.patch; do
  if ! git -C "$zen" apply --reverse --check "$patch" 2>/dev/null; then
    git -C "$zen" apply "$patch"
  fi
done

# Surfer reverses each patch before importing it. Keep the old contents
# available until its version has been removed from the generated engine.
if [[ -d $zen/engine/.git ]]; then
  while IFS= read -r -d '' patch; do
    previous="$zen/${patch#overlay/}"
    if [[ -f $previous ]] && ! cmp -s "$patch" "$previous" &&
        git -C "$zen/engine" apply -R --check "$previous" 2>/dev/null; then
      git -C "$zen/engine" apply -R "$previous"
    fi
  done < <(find overlay/src -name '*.patch' -type f -print0)
fi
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
cp client/view/integrations.css "$zen/src/zen/migration/"
cp client/view/{ui,integrations,guidance,guidance-data,guidance-session,guidance-git}.js "$zen/src/zen/migration/"
cp docs/assets/fonts/{SchibstedGrotesk-Latin.woff2,OFL.txt,Inter-Latin.woff2,Inter-LICENSE.txt} "$zen/src/zen/migration/"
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
  -e NOSTREKA_DISABLE_LTO \
  -e ZEN_DISABLE_LTO \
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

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
  ""|--prepare) ;;
  *) echo "Usage: ./build.sh [--prepare]" >&2; exit 2 ;;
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
if [[ ! -d "$zen/.git" ]]; then
  git init -q "$zen"
fi
if ! git -C "$zen" rev-parse --verify --quiet HEAD >/dev/null; then
  git -C "$zen" fetch --no-tags --depth=1 https://github.com/zen-browser/desktop.git "$revision"
  git -C "$zen" checkout --quiet --detach "$revision"
fi
[[ "$(git -C "$zen" rev-parse HEAD)" == "$revision" ]] || {
  echo "Unexpected Zen revision in $zen" >&2
  exit 1
}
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
  nostreka-build:local bash /build-linux.sh

image="$zen/engine/obj-nostreka/dist/nostreka"
if [[ -n ${NOSTREKA_UPDATE_BASE_URL-} ]]; then
  NOSTREKA_REVISION="$browser_revision" python3 -B updates/check-build.py "$image" "$NOSTREKA_UPDATE_CERT"
fi
echo "Run $image/nostreka"

#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail

cd "$(dirname "$0")"
if [[ $(uname -sm) != "Darwin arm64" ]]; then
  echo "Run this build on an Apple silicon Mac." >&2
  exit 1
fi

if [[ -z ${NOSTREKA_JOBS-} ]]; then
  cores=$(sysctl -n hw.ncpu)
  mem_bytes=$(sysctl -n hw.memsize)
  mem_jobs=$((mem_bytes / 2147483648))
  (( mem_jobs < 1 )) && mem_jobs=1
  NOSTREKA_JOBS=$(( cores < mem_jobs ? cores : mem_jobs ))
fi
if [[ ! $NOSTREKA_JOBS =~ ^[1-9][0-9]*$ ]]; then
  echo "Use a positive integer for NOSTREKA_JOBS." >&2
  exit 1
fi
export NOSTREKA_JOBS

./build.sh --prepare
root=$PWD
NOSTREKA_REVISION=${NOSTREKA_REVISION:-$(git rev-parse --verify HEAD)}
export NOSTREKA_REVISION
export SURFER_PLATFORM=darwin SURFER_COMPAT=aarch64 MACH_TELEMETRY_DISABLE=1
# Surfer records the unpacked Firefox sources in a local, generated repository.
export GIT_AUTHOR_NAME=Builder GIT_AUTHOR_EMAIL=build@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"

cd "build/zen-$(cat zen.rev)"
rustup show active-toolchain
npm ci --no-fund --no-audit
if [[ -d engine/.git ]] && git -C engine rev-parse --verify --quiet HEAD >/dev/null; then
  (cd .surfer/engine && shasum -a 512 -c ../../nostreka/firefox.sha512)
  nostreka/restore.sh "$PWD/engine"
else
  npm run download
  (cd .surfer/engine && shasum -a 512 -c ../../nostreka/firefox.sha512)
fi
npm run import
update_channel=${NOSTREKA_UPDATE_CHANNEL:-nostreka}
if [[ $update_channel == nostreka ]]; then
  npm run build -- --jobs "$NOSTREKA_JOBS"
else
  SURFER_MOZCONFIG_ONLY=1 npm run build
  node nostreka/updates.mjs --mozconfig
  (cd engine && ACCEPTED_MAR_CHANNEL_IDS="$update_channel" MAR_CHANNEL_ID="$update_channel" ./mach build -j "$NOSTREKA_JOBS")
fi
cd engine
./mach package-multi-locale --locales en-US pl

image="$PWD/obj-nostreka/dist/nostreka/Nostreka.app"
if [[ -n ${NOSTREKA_UPDATE_BASE_URL-} ]]; then
  python3 -B "$root/updates/check-build.py" "$image" "$NOSTREKA_UPDATE_CERT"
fi
browser="$image/Contents/MacOS/nostreka"
lipo "$browser" -verify_arch arm64
echo "Run $browser"

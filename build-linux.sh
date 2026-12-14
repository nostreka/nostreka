#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
if [[ $(uname -sm) != "Linux x86_64" ]]; then
  echo "Run this build on Linux x86-64." >&2
  exit 1
fi

export SURFER_PLATFORM=linux SURFER_COMPAT=x86_64 MACH_TELEMETRY_DISABLE=1
# Surfer records the unpacked Firefox sources in a local, generated repository.
export GIT_AUTHOR_NAME=Builder GIT_AUTHOR_EMAIL=build@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"

if ! command -v rustup >/dev/null; then
  rustup-init -y --no-modify-path --profile minimal --default-toolchain none
fi
rustup show active-toolchain
npm ci --no-fund --no-audit
npm run download
(cd .surfer/engine && sha512sum -c ../../nostreka/firefox.sha512)
npm run import
npm run build -- --jobs 6
cd engine
./mach package

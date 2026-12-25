#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
if [[ $(uname -sm) != "Linux x86_64" ]]; then
  echo "Run this build on Linux x86-64." >&2
  exit 1
fi

if [[ -z ${NOSTREKA_JOBS-} ]]; then
  cores=$(nproc)
  mem_kb=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
  mem_jobs=$((mem_kb / 2097152))
  (( mem_jobs < 1 )) && mem_jobs=1
  NOSTREKA_JOBS=$(( cores < mem_jobs ? cores : mem_jobs ))
fi
if [[ ! $NOSTREKA_JOBS =~ ^[1-9][0-9]*$ ]]; then
  echo "Use a positive integer for NOSTREKA_JOBS." >&2
  exit 1
fi
export NOSTREKA_JOBS

export SURFER_PLATFORM=linux SURFER_COMPAT=x86_64 MACH_TELEMETRY_DISABLE=1
if [[ ${1-} == --test ]]; then
  # Use Zen's preference exemptions and only its own browser chrome suites.
  PYTHONPATH=scripts python3 -c 'from run_tests import copy_ignore_prefs; copy_ignore_prefs()'
  cd engine
  manifests=(zen/tests/*/browser.toml)
  # Drag tests need GTK's drag service. Use a virtual display and audio device.
  exec dbus-run-session -- xvfb-run -a -s '-screen 0 1920x1080x24' \
    ./mach mochitest --flavor browser --setpref=media.cubeb.force_mock_context=true \
    "${manifests[@]%/browser.toml}"
fi

# Surfer records the unpacked Firefox sources in a local, generated repository.
export GIT_AUTHOR_NAME=Builder GIT_AUTHOR_EMAIL=build@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"

if ! command -v rustup >/dev/null; then
  rustup-init -y --no-modify-path --profile minimal --default-toolchain none
fi
rustup show active-toolchain
npm ci --no-fund --no-audit
if [[ -d engine/.git ]] && git -C engine rev-parse --verify --quiet HEAD >/dev/null; then
  (cd .surfer/engine && sha512sum -c ../../nostreka/firefox.sha512)
  nostreka/restore.sh "$PWD/engine"
else
  npm run download
  (cd .surfer/engine && sha512sum -c ../../nostreka/firefox.sha512)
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
# Add Polish next to English, as mach package-multi-locale does.
export MOZ_CHROME_MULTILOCALE=pl
make -s -C engine/obj-nostreka chrome-pl
# Assemble the application only. package.sh makes the archives.
make -s -C engine/obj-nostreka/browser/installer stage-package

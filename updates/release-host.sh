#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# One release step on a build machine, run by release.sh over SSH in the kept checkout.
# Every step can run again after an interruption.
set -euo pipefail
unset CDPATH
cd "$(dirname "$0")/.."

step=${1:?expected build, sources, update, installer or test}
: "${NOSTREKA_REVISION:?}" "${MOZ_BUILD_DATE:?}" "${NOSTREKA_TAG:?}"
export NOSTREKA_MAR_BASE_URL="https://github.com/nostreka/nostreka/releases/download/$NOSTREKA_TAG/"
[[ $(git rev-parse HEAD) == "$NOSTREKA_REVISION" ]]
case $(uname -s) in
  Linux) target=Linux_x86_64-gcc3; app=nostreka; ini=application.ini; installer=linux-x64.tar.gz; build=./build.sh; sha=(sha256sum) ;;
  Darwin) target=Darwin_aarch64-gcc3; app=Nostreka.app; ini=Contents/Resources/application.ini; installer=darwin-arm64.dmg; build=./build-macos.sh; sha=(shasum -a 256) ;;
esac
update="build/archives/updates/browser/$target/nostreka"
[[ $(uname -s) != Darwin ]] || caffeinate -i -w $$ &

case $step in
  build)
    # Written last, so an interrupted build is never mistaken for a finished one.
    if [[ $(cat build/release-build 2>/dev/null) != "$NOSTREKA_REVISION $MOZ_BUILD_DATE" ]]; then
      # Keep one Gecko tree and nothing from earlier releases. GitHub has their files.
      rm -rf -- build/release-build build/archives
      find build -maxdepth 1 -name 'zen-*' ! -name "zen-$(cat zen.rev)" -exec rm -rf -- {} +
      mkdir -p build/archives
      "$build"
      echo "$NOSTREKA_REVISION $MOZ_BUILD_DATE" > build/release-build
    fi
    ;;
  sources)
    archive="nostreka-$NOSTREKA_REVISION-source.tar"
    if ! (cd build/archives && "${sha[@]}" -c "$archive.sha256") 2>/dev/null; then
      ./build-seszat.sh --upstream
      python3 sources.py
    fi
    stored=$(gh api 'repos/nostreka/nostreka/releases?per_page=30' \
      --jq ".[] | select(.tag_name == \"$NOSTREKA_TAG\") | .assets[] | select(.name == \"$archive\") | .digest")
    if [[ $stored != "sha256:$(cut -d' ' -f1 "build/archives/$archive.sha256")" ]]; then
      gh release upload "$NOSTREKA_TAG" --repo nostreka/nostreka --clobber "build/archives/$archive"{,.sha256}
    fi
    ;;
  update)
    previous=${2:?expected the previous release tag}
    if ! grep -q "buildID=\"$MOZ_BUILD_DATE\"" "$update/update.xml" 2>/dev/null; then
      rm -rf -- "$update"
      python3 updates/sign-release.py --release
    fi
    mkdir -p ../previous
    base="https://github.com/nostreka/nostreka/releases/download/$previous"
    curl --fail --location --silent --show-error --retry 3 --output ../previous/SHA256SUMS "$base/SHA256SUMS"
    file=$(awk -v end="$installer" 'index($2, end) == length($2) - length(end) + 1 { print $2 }' ../previous/SHA256SUMS)
    check() { (cd ../previous && grep "  $file\$" SHA256SUMS | "${sha[@]}" -c - >/dev/null 2>&1); }
    if ! check; then
      find ../previous -name "nostreka-*-$installer" -delete
      curl --fail --location --silent --show-error --retry 3 --output "../previous/$file" "$base/$file"
      check
    fi
    python3 updates/test-update.py "../previous/$file" "$update"
    ;;
  installer)
    file=${2:?expected the installer name}
    mar=${3:?expected the published update}
    if (cd build/archives && "${sha[@]}" -c "$file.sha256") 2>/dev/null; then
      echo "The installer is ready."
      exit
    fi
    # Another build may have replaced the signed application. The published update contains it.
    if ! grep -qx "BuildID=$MOZ_BUILD_DATE" "build/archives/release/$app/$ini" 2>/dev/null; then
      rm -rf -- build/archives/{release,restored}
      mkdir -p build/archives/restored
      for name in "$mar"{,.sha256}; do
        curl --fail --location --silent --show-error --retry 3 --output "build/archives/restored/$name" "$NOSTREKA_MAR_BASE_URL$name"
      done
      (cd build/archives/restored && "${sha[@]}" -c "$mar.sha256")
      python3 updates/unpack-mar.py "build/archives/restored/$mar" "build/archives/restored/$app"
      rm -- "build/archives/restored/$mar"{,.sha256}
      mv build/archives/restored build/archives/release
    fi
    if [[ $(uname -s) == Darwin ]]; then
      python3 updates/sign-release.py --installer
    else
      ./package.sh --installer
    fi
    ;;
  test)
    rm -f build/release-build
    ./build.sh
    ./build.sh --test
    ;;
  *) echo "Unknown step: $step" >&2; exit 2 ;;
esac

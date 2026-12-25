#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Build and sign one fast-channel MAR update on a build host.
set -euo pipefail
unset CDPATH
cd "$(dirname "$0")/.."

: "${NOSTREKA_REVISION:?}" "${MOZ_BUILD_DATE:?}" "${NOSTREKA_UPDATE_CHANNEL:?}"
: "${NOSTREKA_UPDATE_BASE_URL:?}" "${NOSTREKA_UPDATE_CERT:?}"
[[ $NOSTREKA_UPDATE_CHANNEL =~ ^[a-z0-9][a-z0-9._-]{0,63}$ && $NOSTREKA_UPDATE_CHANNEL != nostreka && $NOSTREKA_UPDATE_CHANNEL != default ]] || {
  echo "Invalid fast channel name: $NOSTREKA_UPDATE_CHANNEL" >&2
  exit 1
}
[[ $(git rev-parse HEAD) == "$NOSTREKA_REVISION" ]]

case $(uname -s)-$(uname -m) in
  Linux-x86_64) key=linux-x64; target=Linux_x86_64-gcc3; build=./build.sh; sha=(sha256sum) ;;
  Darwin-arm64) key=darwin-arm64; target=Darwin_aarch64-gcc3; build=./build-macos.sh; sha=(shasum -a 256) ;;
  *) echo "Unsupported build platform" >&2; exit 1 ;;
esac

[[ $(uname -s) != Darwin ]] || caffeinate -i -w $$ &

# Never leave a release-build marker around after rebuilding with channel settings.
rm -f build/release-build
mkdir -p build/archives

export NOSTREKA_DISABLE_LTO=${NOSTREKA_DISABLE_LTO:-1}
"$build"

client_archive="build/archives/nostreka-client-$key.tar.gz"
client_fresh() {
  [[ -s $client_archive && -s "$client_archive.sha256" ]] || return 1
  (cd build/archives && "${sha[@]}" -c "nostreka-client-$key.tar.gz.sha256" >/dev/null 2>&1) || return 1
  tar -xzOf "$client_archive" nostreka-client/inputs.sha256 2>/dev/null | cmp -s - <(bash seszat/inputs.sh --client)
}
if ! client_fresh; then
  ./build-seszat.sh --upstream
  ./build-seszat.sh --client
fi

update="build/archives/updates/browser/$target/$NOSTREKA_UPDATE_CHANNEL"
rm -rf -- "$update"
export NOSTREKA_SKIP_INSTALLER=${NOSTREKA_SKIP_INSTALLER:-1}
if [[ $NOSTREKA_SKIP_INSTALLER != 1 ]]; then
  rm -f build/archives/nostreka-[0-9]*-"$key".dmg build/archives/nostreka-[0-9]*-"$key".dmg.sha256 \
    build/archives/nostreka-[0-9]*-"$key".tar.gz build/archives/nostreka-[0-9]*-"$key".tar.gz.sha256
fi
if [[ -n ${NOSTREKA_MAR_DATABASE-} && -n ${NOSTREKA_MAR_NICKNAME-} ]]; then
  ./package.sh --mar
else
  python3 updates/sign-release.py --channel
fi

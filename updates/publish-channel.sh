#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Build and publish a fast browser update channel without full release ceremony.
# See updates/README.md.
set -euo pipefail
unset CDPATH
cd "$(dirname "$0")/.."

usage() {
  echo "Usage: ./updates/publish-channel.sh [--platform darwin-arm64|linux-x64|all] [--ref <git-ref>] [--installer] [--config <file>]" >&2
  exit 2
}

platform=all
ref=HEAD
want_installer=0
config=${NOSTREKA_CHANNEL_CONFIG:-$HOME/.config/nostreka/browser-channel.env}
while [[ $# -gt 0 ]]; do
  case $1 in
    --platform) [[ $# -ge 2 ]] || usage; platform=$2; shift 2 ;;
    --ref) [[ $# -ge 2 ]] || usage; ref=$2; shift 2 ;;
    --installer) want_installer=1; shift ;;
    --config) [[ $# -ge 2 ]] || usage; config=$2; shift 2 ;;
    -h|--help) usage ;;
    *) usage ;;
  esac
done

case $platform in
  all|darwin-arm64|linux-x64) ;;
  *) usage ;;
esac

die() { echo "$*" >&2; exit 1; }
say() { printf '%s  %4ds  %s\n' "$(date +%T)" "$SECONDS" "$*"; }

[[ -f $config ]] || die "Describe the channel in $config first. See updates/README.md."
set -a
# shellcheck source=/dev/null
. "$config"
set +a

: "${NOSTREKA_UPDATE_CHANNEL:?Set NOSTREKA_UPDATE_CHANNEL in $config}"
: "${NOSTREKA_UPDATE_BASE_URL:?Set NOSTREKA_UPDATE_BASE_URL in $config}"
[[ $NOSTREKA_UPDATE_CHANNEL =~ ^[a-z0-9][a-z0-9._-]{0,63}$ && $NOSTREKA_UPDATE_CHANNEL != nostreka && $NOSTREKA_UPDATE_CHANNEL != default ]] || \
  die "NOSTREKA_UPDATE_CHANNEL must be a non-default custom channel name (not 'nostreka')."
[[ -n ${NOSTREKA_PUBLISH_DIR-} || -n ${NOSTREKA_PUBLISH_COMMAND-} ]] || \
  die "Set NOSTREKA_PUBLISH_DIR or NOSTREKA_PUBLISH_COMMAND in $config."

channel=$NOSTREKA_UPDATE_CHANNEL
cache_rel=${NOSTREKA_CHANNEL_CACHE:-.cache/nostreka-$channel-release}
sha=$(git rev-parse --verify "${ref}^{commit}")
build_id=${MOZ_BUILD_DATE:-$(date -u +%Y%m%d%H%M%S)}
[[ $build_id =~ ^[0-9]{14}$ ]] || die "Invalid MOZ_BUILD_DATE: $build_id"
skip_installer=$(( 1 - want_installer ))

selected=()
if [[ $platform == all || $platform == linux-x64 ]]; then
  if [[ -n ${NOSTREKA_LINUX_HOST-} ]]; then
    selected+=("linux-x64:$NOSTREKA_LINUX_HOST:Linux_x86_64-gcc3")
  elif [[ $platform == linux-x64 ]]; then
    die "Set NOSTREKA_LINUX_HOST in $config to publish linux-x64."
  fi
fi
if [[ $platform == all || $platform == darwin-arm64 ]]; then
  if [[ -n ${NOSTREKA_MAC_HOST-} ]]; then
    selected+=("darwin-arm64:$NOSTREKA_MAC_HOST:Darwin_aarch64-gcc3")
  elif [[ $platform == darwin-arm64 ]]; then
    die "Set NOSTREKA_MAC_HOST in $config to publish darwin-arm64."
  fi
fi
[[ ${#selected[@]} -gt 0 ]] || die "Set NOSTREKA_MAC_HOST and/or NOSTREKA_LINUX_HOST in $config."

work="$PWD/build/channel/$channel/$build_id"
stage="$work/updates"
logs="$work/logs"
mkdir -p "$stage" "$logs"
mkdir -p "$HOME/.cache"
exec 9>"$HOME/.cache/nostreka-channel-$channel.lock"
flock -n 9 || die "Another publish for channel '$channel' is already running."

run_host() {
  local plat=$1 host=$2 target=$3 log="$logs/$plat.log"
  if [[ $host == local ]]; then
    (
      set -euo pipefail
      set -a
      if [[ -f "$HOME/$cache_rel/env" ]]; then . "$HOME/$cache_rel/env"; fi
      if [[ -f "$HOME/$cache_rel/channel-$channel.env" ]]; then . "$HOME/$cache_rel/channel-$channel.env"; fi
      set +a
      export NOSTREKA_REVISION=$sha MOZ_BUILD_DATE=$build_id
      export NOSTREKA_UPDATE_CHANNEL=$channel NOSTREKA_UPDATE_BASE_URL=$NOSTREKA_UPDATE_BASE_URL
      export NOSTREKA_SKIP_INSTALLER=$skip_installer
      export NOSTREKA_DISABLE_LTO=${NOSTREKA_DISABLE_LTO:-1}
      updates/channel-host.sh
    ) > "$log" 2>&1
    mkdir -p "$stage/browser/$target"
    cp -a "build/archives/updates/browser/$target/$channel" "$stage/browser/$target/"
    if [[ $want_installer == 1 ]]; then
      mkdir -p "$work/installers"
      local ver ext=tar.gz
      ver=$(python3 -c 'import sys, xml.etree.ElementTree as ET; print(ET.parse(sys.argv[1]).getroot().find("update").get("appVersion"))' "$stage/browser/$target/$channel/update.xml")
      [[ $plat != darwin-arm64 ]] || ext=dmg
      cp -a "build/archives/nostreka-$ver-$plat.$ext" "build/archives/nostreka-$ver-$plat.$ext.sha256" "$work/installers/"
    fi
  else
    ssh -o BatchMode=yes -o ServerAliveInterval=15 "$host" bash -s -- "$cache_rel" > "$log" 2>&1 <<'INIT'
set -euo pipefail
cache_rel=$1
case $cache_rel in
  /*) dir=$cache_rel ;;
  *) dir=$HOME/$cache_rel ;;
esac
mkdir -p "$dir/repo"
[[ -d "$dir/repo/.git" ]] || git init -q "$dir/repo"
INIT
    git push -q --force "$host:$cache_rel/repo" "$sha:refs/nostreka/channel/$channel" >> "$log" 2>&1
    ssh -o BatchMode=yes -o ServerAliveInterval=15 "$host" bash -s -- \
      "$cache_rel" "$sha" "$build_id" "$channel" "$NOSTREKA_UPDATE_BASE_URL" "$skip_installer" "${NOSTREKA_DISABLE_LTO:-1}" \
      >> "$log" 2>&1 <<'REMOTE'
set -euo pipefail
cache_rel=$1 sha=$2 build_id=$3 channel=$4 base_url=$5 skip_installer=$6 disable_lto=$7
case $cache_rel in
  /*) cd "$cache_rel" ;;
  *) cd "$HOME/$cache_rel" ;;
esac
set -a
[[ ! -f ./env ]] || . ./env
[[ ! -f "./channel-$channel.env" ]] || . "./channel-$channel.env"
set +a
export NOSTREKA_REVISION=$sha MOZ_BUILD_DATE=$build_id
export NOSTREKA_UPDATE_CHANNEL=$channel NOSTREKA_UPDATE_BASE_URL=$base_url
export NOSTREKA_SKIP_INSTALLER=$skip_installer NOSTREKA_DISABLE_LTO=$disable_lto
cd repo
exec 8>../tree.lock
python3 -c 'import fcntl; fcntl.flock(8, fcntl.LOCK_EX)'
git checkout -q --detach "$sha"
# Keep one Gecko tree, as releases do. One left from an earlier Zen pin takes over 10 GB.
mkdir -p build
find build -maxdepth 1 -name 'zen-*' ! -name "zen-$(cat zen.rev)" -exec rm -rf -- {} +
updates/channel-host.sh </dev/null 8>&-
REMOTE
    mkdir -p "$stage/browser/$target"
    rsync -rt --delete "$host:$cache_rel/repo/build/archives/updates/browser/$target/$channel/" "$stage/browser/$target/$channel/"
    if [[ $want_installer == 1 ]]; then
      mkdir -p "$work/installers"
      local ver ext=tar.gz
      ver=$(python3 -c 'import sys, xml.etree.ElementTree as ET; print(ET.parse(sys.argv[1]).getroot().find("update").get("appVersion"))' "$stage/browser/$target/$channel/update.xml")
      [[ $plat != darwin-arm64 ]] || ext=dmg
      rsync -rt "$host:$cache_rel/repo/build/archives/nostreka-$ver-$plat.$ext" \
        "$host:$cache_rel/repo/build/archives/nostreka-$ver-$plat.$ext.sha256" "$work/installers/"
    fi
  fi
  say "$plat: built and signed ($channel, build $build_id)"
}

say "channel $channel from ${sha:0:10}, build $build_id"
pids=()
for entry in "${selected[@]}"; do
  IFS=: read -r plat host target <<<"$entry"
  run_host "$plat" "$host" "$target" &
  pids+=($!)
done

failed=0
for pid in "${pids[@]}"; do
  wait "$pid" || failed=1
done
if [[ $failed != 0 ]]; then
  for entry in "${selected[@]}"; do
    plat=${entry%%:*}
    echo "--- $plat ($logs/$plat.log) ---" >&2
    tail -n 20 "$logs/$plat.log" >&2 || true
  done
  die "Channel publish failed. Full logs are in $logs."
fi

if [[ -n ${NOSTREKA_PUBLISH_DIR-} ]]; then
  for entry in "${selected[@]}"; do
    IFS=: read -r plat host target <<<"$entry"
    python3 updates/publish-feed.py \
      "$stage/browser/$target/$channel" \
      "$NOSTREKA_PUBLISH_DIR/updates/browser/$target/$channel"
  done
fi

if [[ -n ${NOSTREKA_PUBLISH_COMMAND-} ]]; then
  bash -c "$NOSTREKA_PUBLISH_COMMAND \"\$1\"" _ "$stage"
fi

say "live: $NOSTREKA_UPDATE_BASE_URL/updates/browser/<target>/$channel/update.xml"
if [[ $want_installer == 1 ]]; then
  say "bootstrap installers in $work/installers"
fi

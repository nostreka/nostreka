#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
unset CDPATH

root=$(cd "$(dirname "$0")" && pwd -P)
headless=false
if [[ ${1-} == --headless ]]; then
  headless=true
  flags=(--headless)
  shift
  if [[ ${1-} == --host-only ]]; then
    flags+=(--host-only)
    shift
  fi
fi
if ! $headless; then
  dist="$root/build/zen-$(cat "$root/zen.rev")/engine/obj-nostreka/dist/nostreka"
  case $(uname -s) in
    Darwin) browser="$dist/Nostreka.app/Contents/MacOS/nostreka" ;;
    *) browser="$dist/nostreka" ;;
  esac
  browser=${NOSTREKA_BROWSER:-$browser}
  client=${NOSTREKA_CLIENT:-$root/build/nostreka-client}
  if [[ -x "$client/node" && -f "$client/client/main.mjs" ]]; then
    export NOSTREKA_CLIENT="$client"
  fi
  if [[ ! -x "$browser" ]]; then
    echo "Build the browser with ./build.sh first or set NOSTREKA_BROWSER." >&2
    exit 1
  fi
fi
host=${NOSTREKA_SESZAT:-$root/build/seszat/seszat}
session=${NOSTREKA_SESSION:-$root/build/seszat/local-session.py}
project=${NOSTREKA_PROJECT:-}
unset NOSTREKA_SESSION NOSTREKA_PROJECT NOSTREKA_SESZAT
if ! $headless && [[ $# == 0 && -z $project ]]; then
  exec "$browser"
fi
project=${1-$project}
[[ $# -le 1 && -d $project ]] || { echo "Usage: ./run.sh [[--headless [--host-only]] project-directory]" >&2; exit 2; }
project=$(cd -- "$project" && pwd -P)

# Inherited engine settings must not select a different local host.
unset VITE_DEV_SERVER_URL "${!SESZAT_@}" "${!T3CODE_@}"
if [[ ! -x $host || ! -f $host || ! -f $session ]]; then
  if $headless; then
    echo "Run ./build-seszat.sh first or set NOSTREKA_SESZAT and NOSTREKA_SESSION." >&2
    exit 1
  fi
  echo "Local host unavailable. Starting Nostreka as a client." >&2
  exec "$browser"
fi
[[ $host == /* ]] || host="$PWD/$host"
[[ $session == /* ]] || session="$PWD/$session"
export NOSTREKA_PROJECT="$project" NOSTREKA_SESZAT="$host" NOSTREKA_SESSION="$session"
export NOSTREKA_HOME="${NOSTREKA_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/nostreka/host}"
[[ $NOSTREKA_HOME == /* ]] || NOSTREKA_HOME="$PWD/$NOSTREKA_HOME"
if $headless; then
  exec /usr/bin/python3 -I "$session" "${flags[@]}" "$NOSTREKA_HOME" "$host" "$project"
fi
exec "$browser"

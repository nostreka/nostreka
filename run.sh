#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
unset CDPATH

root=$(cd "$(dirname "$0")" && pwd -P)
headless=false
if [[ ${1-} == --headless ]]; then
  headless=true
  shift
fi
if ! $headless; then
  dist="$root/build/zen-$(cat "$root/zen.rev")/engine/obj-nostreka/dist/nostreka"
  case $(uname -s) in
    Darwin) browser="$dist/Nostreka.app/Contents/MacOS/nostreka" ;;
    *) browser="$dist/nostreka" ;;
  esac
  browser=${NOSTREKA_BROWSER:-$browser}
  if [[ ! -x "$browser" ]]; then
    echo "Build the browser with ./build.sh first or set NOSTREKA_BROWSER." >&2
    exit 1
  fi
fi
t3=${NOSTREKA_T3:-$root/build/seszat/t3}
unset NOSTREKA_SESSION NOSTREKA_PROJECT NOSTREKA_T3
if ! $headless && [[ $# == 0 ]]; then
  exec "$browser"
fi
[[ $# == 1 && -d $1 ]] || { echo "Usage: ./run.sh [[--headless] project-directory]" >&2; exit 2; }
project=$(cd -- "$1" && pwd -P)

# A parent T3 session may have a different home, network policy or development server.
unset VITE_DEV_SERVER_URL "${!T3CODE_@}"
if [[ ! -f "$t3" || ! -x "$t3" ]]; then
  if $headless; then
    echo "Run ./build-seszat.sh first or set NOSTREKA_T3 to a local executable." >&2
    exit 1
  fi
  echo "Seszat unavailable. Starting Nostreka without conversations." >&2
  exec "$browser"
fi
[[ $t3 == /* ]] || t3="$PWD/$t3"
export NOSTREKA_PROJECT="$project"
export NOSTREKA_T3="$t3"
export NOSTREKA_SESSION="$root/local-session.py"
export NOSTREKA_HOME="${NOSTREKA_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/nostreka/seszat}"
[[ $NOSTREKA_HOME == /* ]] || NOSTREKA_HOME="$PWD/$NOSTREKA_HOME"
if $headless; then
  exec /usr/bin/python3 -I "$NOSTREKA_SESSION" --headless "$NOSTREKA_HOME" "$NOSTREKA_T3" "$project"
fi
exec "$browser"

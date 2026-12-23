#!/bin/sh
# SPDX-License-Identifier: MPL-2.0
# Install or update Nostreka AI on Linux x86-64 or macOS Apple silicon.
# Usage:
#   curl -fsSL https://nostreka.com/install-ai.sh | sh
#   curl -fsSL https://nostreka.com/install-ai.sh | sh -s -- setup --origin https://connect.example.org
#   curl -fsSL https://nostreka.com/install-ai.sh | sh -s -- setup --role browser
set -eu

FEED_URL="${NOSTREKA_AI_FEED_URL:-https://raw.githubusercontent.com/nostreka/nostreka/browser-updates/updates/ai/latest.json}"
EXPECTED_ORIGIN="https://github.com/nostreka/nostreka/releases/download/"
PUBKEY_SPKI="MCowBQYDK2VwAyEATrMBlJMpab/sC4OpPbOcV4uSVZf8WFclczBfgMgeg2E="

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

need() {
  command -v "$1" >/dev/null 2>&1 || die "Missing required command: $1"
}

run_cmd() {
  cmd="$1"
  shift
  if [ ! -t 0 ] && ( : </dev/tty ) 2>/dev/null; then
    "$cmd" "$@" </dev/tty
  else
    "$cmd" "$@"
  fi
}

case "$(uname -s):$(uname -m)" in
  Linux:x86_64) platform="linux-x64" ;;
  Darwin:arm64) platform="darwin-arm64" ;;
  *) die "Nostreka AI currently supports Linux x86-64 and macOS Apple silicon." ;;
esac

case "${XDG_DATA_HOME:-}" in
  /*) data_home="$XDG_DATA_HOME" ;;
  *) data_home="$HOME/.local/share" ;;
esac

# Resolve the role before checking or updating a conversation host. A failed
# first Browser download may need a newer installer to finish setup.
browser_setup=false
if [ "${1:-}" = setup ]; then
  previous=
  for arg in "$@"; do
    if [ "$previous" = --role ] && [ "$arg" = browser ]; then
      browser_setup=true
      break
    fi
    previous=$arg
  done
fi
if [ "$browser_setup" = true ]; then
  [ "$platform" = linux-x64 ] || die "Browser requires Linux x86-64."
  browser_dir="$data_home/nostreka-browser"
  if [ -d "$browser_dir/runtime" ] && [ -x "$browser_dir/ai/nostreka-ai" ]; then
    run_cmd "$browser_dir/ai/nostreka-ai" "$@"
    exit 0
  fi
fi

need curl
need tar
need base64
if command -v sha256sum >/dev/null 2>&1; then
  sha256_file() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
  sha256_file() { shasum -a 256 "$1" | awk '{print $1}'; }
else
  die "Missing required command: sha256sum or shasum"
fi

umask 077
tmp=$(mktemp -d "${TMPDIR:-/tmp}/nostreka-ai-install.XXXXXX")
trap 'rm -rf "$tmp"' EXIT INT TERM HUP

curl --fail --location --silent --show-error --retry 3 --output "$tmp/latest.json" "$FEED_URL"

payload_b64=$(sed -n 's/.*"payload":"\([^"]*\)".*/\1/p' "$tmp/latest.json")
[ -n "$payload_b64" ] || die "Invalid Nostreka AI release manifest."
(printf '%s' "$payload_b64" | base64 -d 2>/dev/null || printf '%s' "$payload_b64" | base64 -D) > "$tmp/payload.json"

origin=$(sed -n 's/.*"origin":"\([^"]*\)".*/\1/p' "$tmp/payload.json")
tag=$(sed -n 's/.*"tag":"\([^"]*\)".*/\1/p' "$tmp/payload.json")
build=$(sed -n 's/.*"build":\([0-9][0-9]*\).*/\1/p' "$tmp/payload.json")
expected_sha=$(sed -n "s/.*\"$platform\":\"\([0-9a-f]\{64\}\)\".*/\1/p" "$tmp/payload.json")

[ "$origin" = "$EXPECTED_ORIGIN" ] || die "Unexpected Nostreka AI release origin."
printf '%s' "$tag" | grep -Eq '^ai-v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || die "Invalid Nostreka AI release tag."
[ -n "$build" ] || die "Invalid Nostreka AI build number."
printf '%s' "$expected_sha" | grep -Eq '^[0-9a-f]{64}$' || die "Missing checksum for $platform."

ai_dir="$data_home/nostreka/ai"
installed="$ai_dir/nostreka-ai"
bin_dir="${NOSTREKA_BIN_DIR:-$HOME/.local/bin}"

link_bin() {
  mkdir -p "$bin_dir"
  for name in nostreka-ai ntsk; do
    target="$ai_dir/$name"
    if [ -x "$target" ] && { [ ! -e "$bin_dir/$name" ] || [ -L "$bin_dir/$name" ]; }; then
      ln -s "$target" "$tmp/$name.link"
      mv -f "$tmp/$name.link" "$bin_dir/$name"
    fi
  done
}

path_hint() {
  case ":${PATH:-}:" in
    *":$bin_dir:"*) return 0 ;;
  esac
  printf 'Linked %s/nostreka-ai. Add %s to PATH to run it by name.\n' "$bin_dir" "$bin_dir"
}

if [ "$browser_setup" = false ] && [ -x "$installed" ] && [ ! -f "$ai_dir/local-session.py" ]; then
  cur_build=""
  if [ -f "$ai_dir/release.json" ]; then
    cur_build=$(sed -n 's/.*"build":[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$ai_dir/release.json")
  fi
  if [ -n "$cur_build" ]; then
    if [ "$build" -gt "$cur_build" ]; then
      printf 'Updating Nostreka AI to %s (build %s)...\n' "$tag" "$build"
      "$installed" update "$tag"
    else
      printf 'Nostreka AI %s (build %s) is already up to date.\n' "$tag" "$cur_build"
    fi
  else
    printf 'Existing unsigned Nostreka AI installation left unchanged at %s.\n' "$installed"
  fi
  link_bin
  path_hint
  if [ "$#" -gt 0 ]; then
    rm -rf "$tmp"
    trap - EXIT INT TERM HUP
    if [ ! -t 0 ] && [ -r /dev/tty ]; then
      exec "$installed" "$@" </dev/tty
    else
      exec "$installed" "$@"
    fi
  fi
  exit 0
fi

archive="nostreka-ai-$platform.tar.gz"
printf 'Downloading Nostreka AI %s (%s)...\n' "$tag" "$platform"
curl --fail --location --silent --show-error --retry 3 --output "$tmp/$archive" "${origin}${tag}/${archive}"

actual_sha=$(sha256_file "$tmp/$archive")
[ "$actual_sha" = "$expected_sha" ] || die "Checksum mismatch for $archive."

tar -xzf "$tmp/$archive" -C "$tmp"
grep -Fq "$PUBKEY_SPKI" "$tmp/nostreka-ai/release.json" || die "Downloaded release does not match the official signing key."

if [ "$#" -gt 0 ] && [ "$1" = "setup" ]; then
  run_cmd "$tmp/nostreka-ai/nostreka-ai" "$@"
  if [ "$browser_setup" = false ]; then
    link_bin
    path_hint
  fi
  exit 0
fi

"$tmp/nostreka-ai/nostreka-ai" install >/dev/null
link_bin

if [ "$#" -gt 0 ]; then
  rm -rf "$tmp"
  trap - EXIT INT TERM HUP
  if [ ! -t 0 ] && [ -r /dev/tty ]; then
    exec "$installed" "$@" </dev/tty
  else
    exec "$installed" "$@"
  fi
fi

printf 'Installed Nostreka AI %s (%s).\n' "$tag" "$installed"
path_hint
printf 'Run `nostreka-ai setup` to configure a background service, or `nostreka-ai --help`.\n'

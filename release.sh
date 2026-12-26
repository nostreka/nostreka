#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Release the desktop browser from the checked-out commit on main. See RELEASING.md.
# Run it again after an interruption. It continues with the same build.
# With --test, only build this commit on Linux and run the whole browser test suite.
set -euo pipefail
unset CDPATH
cd "$(dirname "$0")"
[[ $# == 0 || $* == --test ]] || { echo "Usage: ./release.sh [--test]" >&2; exit 2; }

die() { echo "$*" >&2; exit 1; }
say() { printf '%s  %4ds  %s\n' "$(date +%T)" "$SECONDS" "$*"; }

config=${NOSTREKA_RELEASE_CONFIG:-$HOME/.config/nostreka/browser-release.env}
[[ -f $config ]] || die "Describe the build machines in $config first. See RELEASING.md."
set -a
# shellcheck source=/dev/null
. "$config"
set +a
: "${NOSTREKA_LINUX_HOST:?}" "${NOSTREKA_MAC_HOST:?}"

on() { # host, step, arguments
  ssh -o BatchMode=yes -o ServerAliveInterval=15 "$1" bash -s -- "$sha" "$build_id" "$tag" "${@:2}" <<'REMOTE'
set -euo pipefail
cd ~/.cache/nostreka-release
. ./env
export NOSTREKA_REVISION=$1 MOZ_BUILD_DATE=$2 NOSTREKA_TAG=$3
shift 3
cd repo
# A lost connection leaves the remote step running, and tests share the tree with releases.
# Wait for them. Only this shell keeps the lock, not the background processes of a build.
if [[ $1 == sources ]]; then exec 8>../sources.lock; else exec 8>../tree.lock; fi
python3 -c 'import fcntl; fcntl.flock(8, fcntl.LOCK_EX)'
if [[ $1 == build || $1 == installer || $1 == test ]]; then
  git fetch -q origin main
  git checkout -q --detach "$NOSTREKA_REVISION"
fi
updates/release-host.sh "$@" </dev/null 8>&-
REMOTE
}

repo=nostreka/nostreka
sha=$(git rev-parse --verify HEAD)
[[ -z $(git status --porcelain) ]] || die "Release from a clean checkout."
version=$(sed -nE 's/^\+ *"displayVersion": "(0\.1a[0-9]+)",$/\1/p' patches/identity.patch)
[[ $version =~ ^0\.1a([0-9]+)$ ]] || die "Expected one displayVersion in patches/identity.patch"
tag=v0.1.0-alpha.${BASH_REMATCH[1]}
if [[ ${1-} == --test ]]; then
  build_id=$(date -u +%Y%m%d%H%M%S)
  on "$NOSTREKA_LINUX_HOST" test
  exit
fi

work="$PWD/build/release/$tag"
archives="$work/archives"
logs="$work/logs"
mkdir -p "$HOME/.cache"
exec 9>"$HOME/.cache/nostreka-release.lock"
flock -n 9 || die "Another browser release is running."

# Once browsers can install this version, only its installers can be missing. Finish that release
# from its own commit, even when main has moved on.
published=$(gh api "repos/$repo/releases?per_page=60" \
  --jq ".[] | select(.tag_name == \"$tag\" and (.draft | not)) | .target_commitish")
sha=${published:-$sha}

# Get back what an earlier run published, in case its files are gone.
restore() {
  local pair target
  gh release download "$tag" --repo "$repo" --dir "$archives" \
    --pattern "nostreka-$sha-source.tar.sha256" --pattern "*.tar.gz*" --pattern "*.dmg*"
  for pair in Linux_x86_64-gcc3:linux-x64 Darwin_aarch64-gcc3:darwin-arm64; do
    target="updates/browser/${pair%%:*}/nostreka"
    gh release download "$tag" --repo "$repo" --dir "$archives/$target" --pattern "*-${pair#*:}-*.mar*"
    gh api "repos/$repo/contents/$target/update.xml?ref=browser-updates" \
      -H "Accept: application/vnd.github.raw+json" > "$archives/$target/update.xml"
    grep -q "/releases/download/$tag/" "$archives/$target/update.xml" || die "The update feed does not offer $tag yet."
  done
  build_id=$(sed -nE 's/.* buildID="([0-9]{14})".*/\1/p' "$archives/$target/update.xml")
}

# Both platforms share one build ID. An interrupted release keeps its own.
built_sha=
[[ ! -f $work/build ]] || read -r built_sha build_id < "$work/build"
if [[ $built_sha != "$sha" ]]; then
  rm -rf -- "$work"
  mkdir -p "$archives" "$logs"
  if [[ -n $published ]]; then restore; else build_id=$(date -u +%Y%m%d%H%M%S); fi
  echo "$sha $build_id" > "$work/build"
fi
export NOSTREKA_REVISION=$sha
# The archives take several hundred megabytes, which /tmp may not have.
export TMPDIR="$work/tmp"
rm -rf -- "$TMPDIR"
mkdir -p "$TMPDIR"
publish() { .github/scripts/publish-browser-release.sh "$1" "$tag" "$archives"; }

# Updates are tested from the newest release that already has its installers.
previous=$(gh api "repos/$repo/releases?per_page=60" --jq "[.[] | select((.draft | not) and .tag_name != \"$tag\"
  and (.tag_name | test(\"^v[0-9]\")) and ([.assets[].name] | (any(endswith(\"linux-x64.tar.gz\"))
  and any(endswith(\"darwin-arm64.dmg\")))))][0].tag_name")
[[ $previous == v* ]] || die "Could not find the previous browser release."


# CI already built and checked the conversation client from this commit.
client() { # platform, host
  local name=nostreka-client-$1 run
  while :; do
    # A run that hasn't finished has no conclusion. A new push has no run for a few seconds.
    run=$(gh api "repos/$repo/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=$sha" \
      --jq '.workflow_runs[0] | "\(.id) \(.conclusion)"')
    [[ $run =~ ^(null|[0-9]+)\ (null|success)$ ]] || die "CI did not pass for $sha: $run"
    [[ $run == null* || -z $(gh api "repos/$repo/actions/runs/${run% *}/artifacts?name=$name" --jq '.artifacts[].id') ]] || break
    sleep 10
  done
  if ! (cd "$work/$name" && sha256sum --quiet -c "$name.tar.gz.sha256") 2>/dev/null; then
    rm -rf -- "${work:?}/$name"
    gh run download "${run% *}" --repo "$repo" --name "$name" --dir "$work/$name"
  fi
  rsync -t "$work/$name/$name.tar.gz"{,.sha256} "$2:.cache/nostreka-release/repo/build/archives/"
}

# rsync skips what an earlier run already copied.
collect() { rsync -rt --partial "$1:.cache/nostreka-release/repo/build/archives/$2" "$archives/$3"; }

platform() { # platform, host, update target
  local log="$logs/$1"
  on "$2" build > "$log-build.log" 2>&1
  say "$1: built"
  if [[ $1 == linux-x64 ]]; then
    on "$2" sources > "$log-sources.log" 2>&1 &
    local sources=$!
  fi
  client "$1" "$2" > "$log-client.log" 2>&1
  on "$2" update "$previous" > "$log-update.log" 2>&1
  mkdir -p "$archives/updates/browser"
  collect "$2" "updates/browser/$3" updates/browser/
  say "$1: signed, updated from $previous and restarted with its data"
  if [[ -n ${sources-} ]]; then
    wait "$sources"
    collect "$2" "nostreka-$sha-source.tar.sha256" ""
    say "source archive uploaded"
  fi
}

finish() { # wait for these background jobs, stop at the first failure
  local job
  while [[ -n $(jobs -rp) ]]; do
    wait -n || stop
  done
  for job; do wait "$job" || stop; done # Catches one that failed between two waits.
}

stop() {
  # shellcheck disable=SC2046 # One argument per job.
  kill $(jobs -rp) 2>/dev/null || true
  tail -n 15 "$logs"/*.log >&2
  die "Release stopped. Full logs are in $logs. Run ./release.sh again to continue."
}

# Find missing access now, not after the builds. A dry run signs in but changes nothing.
for remote in "${NOSTREKA_GIT_REMOTE:=https://github.com/$repo.git}" "${HOMEBREW_TAP_REMOTE:=https://github.com/nostreka/homebrew-tap.git}"; do
  git push -q --dry-run "$remote" "HEAD:refs/heads/release-access-check" || die "Cannot push to $remote."
done
export NOSTREKA_GIT_REMOTE HOMEBREW_TAP_REMOTE

say "$tag from ${sha:0:10}, build $build_id, updating from $previous"
publish draft
if [[ -z $published ]]; then
  platform linux-x64 "$NOSTREKA_LINUX_HOST" Linux_x86_64-gcc3 & linux=$!
  platform darwin-arm64 "$NOSTREKA_MAC_HOST" Darwin_aarch64-gcc3 & mac=$!
  finish "$linux" "$mac"
fi
publish update
say "live: browsers can install $version"

installer() { # host, file, update target
  local mar
  ! (cd "$archives" && sha256sum --quiet -c "$2.sha256") 2>/dev/null || return 0
  mar=$(sed -nE 's|.* URL="[^"]*/([^/"]+\.mar)".*|\1|p' "$archives/updates/browser/$3/nostreka/update.xml")
  on "$1" installer "$2" "$mar" > "$logs/$2.log" 2>&1
  collect "$1" "$2" ""
  collect "$1" "$2.sha256" ""
}
installer "$NOSTREKA_LINUX_HOST" "nostreka-$version-linux-x64.tar.gz" Linux_x86_64-gcc3 & linux=$!
installer "$NOSTREKA_MAC_HOST" "nostreka-$version-darwin-arm64.dmg" Darwin_aarch64-gcc3 & mac=$!
finish "$linux" "$mac"
say "installers ready"

if [[ -n ${NOSTREKA_ARCH_KEY-} ]]; then
  GNUPGHOME=$(mktemp -d /dev/shm/nostreka-gnupg.XXXXXXXX)
  export GNUPGHOME
  trap 'gpgconf --kill gpg-agent || true; rm -rf -- "$GNUPGHOME"' EXIT
  $NOSTREKA_SECRET_COMMAND "$NOSTREKA_ARCH_KEY" | gpg --batch --import 2>/dev/null
fi
publish installers
say "installers, Homebrew and Arch published"

# Point the documentation at this release and leave main ready for the next one.
next="$work/next"
rm -rf -- "$next"
git clone -q --depth=1 "$NOSTREKA_GIT_REMOTE" "$next"
python3 updates/after-release.py "$next" "$tag" "$version" "$sha" "$build_id"
if [[ -n $(git -C "$next" status --porcelain) ]]; then
  git -C "$next" checkout -q -b "after-$tag"
  git -C "$next" commit -q -S -a -m "Link browser $version and start the next version"
  git -C "$next" push -q --force origin "after-$tag"
  url=$(gh pr list --repo "$repo" --head "after-$tag" --json url --jq '.[].url')
  [[ -n $url ]] || url=$(gh pr create --repo "$repo" --head "after-$tag" --base main \
    --title "Link browser $version and start the next version" \
    --body "Points the downloads and sources to [$tag](https://github.com/$repo/releases/tag/$tag) and raises the version, so the next release can start from \`main\`.")
  echo "$url"
  sleep 20 # GitHub registers the checks a moment after the pull request.
  gh pr checks "$url" --watch --fail-fast >/dev/null
  gh pr merge "$url" --merge --delete-branch
fi
say "done"

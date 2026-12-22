#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Publish a built and signed two-platform browser release. release.sh runs these in order:
#   draft       create the unpublished GitHub release that receives the source archive
#   update      publish both updates and switch the update feed, so browsers receive them
#   installers  add the installers and update the Homebrew cask and the Arch repository
set -euo pipefail
shopt -s inherit_errexit 2>/dev/null || true
unset CDPATH

die() { echo "$*" >&2; exit 1; }

cmd=${1-}
tag=${2-}
dir=${3:-build/archives}
case "$cmd" in
  draft|update|installers) ;;
  *) echo "Usage: $0 <draft|update|installers> <tag> [archives-dir=build/archives]" >&2; exit 2 ;;
esac
[[ $tag != *$'\n'* && $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ && ${#tag} -le 128 ]] || {
  echo "Invalid browser tag: $tag" >&2
  exit 2
}

repo=${GITHUB_REPOSITORY:-nostreka/nostreka}
sha=${NOSTREKA_REVISION:-$(git rev-parse --verify HEAD)}
[[ $sha =~ ^[0-9a-f]{40}$ ]] || die "Expected 40-hex commit SHA: $sha"
if [[ $(uname -s) == Darwin ]]; then sha256=(shasum -a 256); else sha256=(sha256sum); fi
if [[ $cmd != draft ]]; then
  for v in GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL; do
    test -n "${!v-}" || die "Set $v so your local Git email is not published."
  done
fi
remote=${NOSTREKA_GIT_REMOTE:-https://github.com/$repo.git}
branch=${BROWSER_UPDATES_BRANCH:-browser-updates}

if [[ $cmd == draft ]]; then
  state=$(gh release view "$tag" --repo "$repo" --json isDraft,targetCommitish --jq '"\(.isDraft) \(.targetCommitish)"' 2>/dev/null || true)
  case "$state" in
    "true $sha") echo "Draft $tag already exists for $sha"; exit 0 ;;
    "true "*) gh release delete "$tag" --repo "$repo" --yes ;; # An abandoned attempt nobody has seen.
    "false $sha") echo "$tag is already public. Continuing with what is missing."; exit 0 ;;
    "") ;;
    *) die "$tag already released another commit. Raise displayVersion first." ;;
  esac
  # Browser and AI tags share this repository, so list changes since the previous browser tag.
  prev=$(gh release list --repo "$repo" --exclude-drafts --limit 100 --json tagName \
    --jq '[.[].tagName | select(test("^v[0-9]"))][0] // ""')
  notes_from=()
  [[ -z $prev ]] || notes_from=(--notes-start-tag "$prev")
  gh release create "$tag" --repo "$repo" --target "$sha" --draft --prerelease \
    --title "Nostreka $tag" --generate-notes ${notes_from[@]+"${notes_from[@]}"} \
    --notes "Official Nostreka browser prerelease $tag from verified commit $sha. If you run Nostreka AI on this computer, read the [local host upgrade instructions](https://github.com/$repo/blob/$sha/HOST.md#keep-an-existing-installation) before enabling it."
  exit 0
fi

dir=$(cd "$dir" && pwd -P)
work=$(mktemp -d "${TMPDIR:-/tmp}/nostreka-browser-pub.XXXXXX")
trap 'rm -rf "$work"' EXIT

xml_tag_attr() { grep -m1 "<$2 " "$1" | sed -nE "s/.*[[:space:]]$3=[\"']([^\"']+)[\"'].*/\1/p"; }
sha512_of() { openssl dgst -sha512 -r "$1" | awk '{print $1}'; }
size_of() { wc -c < "$1" | tr -d ' '; }

check_mar_header() {
  local file=$1 expected_size=$2 hdr
  hdr=$(head -c 20 "$file" | od -A n -t x1 | tr -d ' \n')
  [[ ${#hdr} -eq 40 && ${hdr:0:8} == 4d415231 ]] || die "Not a MAR archive: $file"
  (( 16#${hdr:16:16} == expected_size )) || die "Unsigned or malformed MAR size header: $file"
  (( 16#${hdr:32:8} >= 1 )) || die "Unsigned MAR (0 signatures): $file"
}

l_upd="$dir/updates/browser/Linux_x86_64-gcc3/nostreka"
m_upd="$dir/updates/browser/Darwin_aarch64-gcc3/nostreka"
l_xml="$l_upd/update.xml"
m_xml="$m_upd/update.xml"
base_url="https://github.com/$repo/releases/download/$tag/"

check_manifest() {
  local xml=$1 upd=$2 platform=$3
  local ver disp plat_ver build url hash512 size mar
  test -s "$xml" || die "Missing update manifest: $xml"
  test "$(grep -c '<update ' "$xml")" -eq 1 || die "Expected single <update> in $xml"
  test "$(grep -c '<patch ' "$xml")" -eq 1 || die "Expected single <patch> in $xml"
  test "$(xml_tag_attr "$xml" update type)" = minor || die "Expected minor update in $xml"
  ver=$(xml_tag_attr "$xml" update appVersion)
  disp=$(xml_tag_attr "$xml" update displayVersion)
  plat_ver=$(xml_tag_attr "$xml" update platformVersion)
  build=$(xml_tag_attr "$xml" update buildID)
  [[ $ver =~ ^[0-9a-z.]+$ ]] || die "Invalid appVersion in $xml: $ver"
  test "$disp" = "$ver" || die "displayVersion != appVersion in $xml"
  [[ $plat_ver =~ ^[0-9.]+$ ]] || die "Invalid platformVersion in $xml: $plat_ver"
  [[ $build =~ ^[0-9]{14}$ ]] || die "Invalid buildID in $xml: $build"
  test "$(xml_tag_attr "$xml" patch type)" = complete || die "Expected complete patch in $xml"
  test "$(xml_tag_attr "$xml" patch hashFunction)" = sha512 || die "Expected sha512 hashFunction in $xml"
  hash512=$(xml_tag_attr "$xml" patch hashValue)
  size=$(xml_tag_attr "$xml" patch size)
  url=$(xml_tag_attr "$xml" patch URL)
  [[ $hash512 =~ ^[0-9a-f]{128}$ ]] || die "Invalid hashValue in $xml"
  [[ $size =~ ^[1-9][0-9]*$ ]] || die "Invalid size in $xml: $size"
  mar="nostreka-${ver}-${build}-${platform}-${hash512:0:12}.mar"
  test "$url" = "${base_url}${mar}" || die "Unexpected MAR URL or platform in $xml: $url (expected ${base_url}${mar})"
  test -s "$upd/$mar" || die "Missing MAR: $upd/$mar"
  test -s "$upd/$mar.sha256" || die "Missing MAR checksum: $upd/$mar.sha256"
  test "$(wc -l < "$upd/$mar.sha256" | tr -d ' ')" -eq 1 || die "Malformed $upd/$mar.sha256"
  test "$(awk '{print $2}' "$upd/$mar.sha256")" = "$mar" || die "Unexpected filename in $upd/$mar.sha256"
  (cd "$upd" && "${sha256[@]}" -c "$mar.sha256" >/dev/null) || die "MAR sha256 mismatch: $upd/$mar"
  test "$(size_of "$upd/$mar")" = "$size" || die "MAR size mismatch: $upd/$mar"
  test "$(sha512_of "$upd/$mar")" = "$hash512" || die "MAR sha512 mismatch: $upd/$mar"
  check_mar_header "$upd/$mar" "$size"
  cm_mar=$mar
  cm_ver=$ver
}

check_manifest "$l_xml" "$l_upd" linux-x64
l_mar=$cm_mar; l_ver=$cm_ver
check_manifest "$m_xml" "$m_upd" darwin-arm64
m_mar=$cm_mar; m_ver=$cm_ver
test "$l_ver" = "$m_ver" || die "Mismatched appVersion in update.xml: $l_ver vs $m_ver"
ver=$l_ver
l_inst="nostreka-$ver-linux-x64.tar.gz"
m_inst="nostreka-$ver-darwin-arm64.dmg"
src_tar="nostreka-$sha-source.tar"

check_green_main() {
  local main_sha status run_json
  main_sha=$(gh api "repos/$repo/git/ref/heads/main" --jq '.object.sha')
  if [[ $main_sha != "$sha" ]]; then
    status=$(gh api "repos/$repo/compare/$sha...$main_sha" --jq '.status')
    [[ $status == ahead || $status == identical ]] || die "$sha is not on main."
  fi
  while :; do
    run_json=$(gh api "repos/$repo/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=$sha&per_page=20" \
      | jq -c --arg sha "$sha" '
        [(.workflow_runs // [])[] | select(.event == "push" and .head_branch == "main" and .head_sha == $sha)]
        | sort_by(.run_number, (.run_attempt // 0), .id) | last // empty')
    test -n "$run_json" || die "No push CI run on main for $sha."
    jq -e '.status != "completed"' <<<"$run_json" >/dev/null || break
    sleep 10
  done
  jq -e '.status == "completed" and .conclusion == "success"' <<<"$run_json" >/dev/null || \
    die "Latest push CI run on main for $sha is not green."
}

# GitHub reports the SHA-256 of what it stored. Only the release list includes drafts.
check_uploads() {
  local published name expected
  published=$(gh api "repos/$repo/releases?per_page=30" \
    --jq ".[] | select(.tag_name == \"$tag\") | .assets[] | \"\(.digest) \(.name)\"")
  while read -r expected name; do
    grep -Fxq "sha256:$expected $name" <<<"$published" || die "GitHub has no matching copy of $name"
  done < "$dir/SHA256SUMS"
}

# Clients follow the public redirect, so check exactly what they will download.
verify_updates() {
  local xml url mar size
  for xml in "$l_xml" "$m_xml"; do
    url=$(xml_tag_attr "$xml" patch URL)
    mar="${url#"$base_url"}"
    size=$(xml_tag_attr "$xml" patch size)
    curl --fail --location --silent --show-error --retry 5 --retry-all-errors --output "$work/$mar" "$url"
    test "$(size_of "$work/$mar")" = "$size" || die "Downloaded MAR size mismatch: $mar"
    test "$(sha512_of "$work/$mar")" = "$(xml_tag_attr "$xml" patch hashValue)" || die "Downloaded MAR sha512 mismatch: $mar"
  done
}

check_prev_feed() {
  local prev=$1 cur=$2 platform=$3 prev_build cur_build prev_url
  [[ -s $prev ]] || return 0
  if cmp -s "$prev" "$cur"; then return 0; fi
  prev_build=$(xml_tag_attr "$prev" update buildID)
  cur_build=$(xml_tag_attr "$cur" update buildID)
  [[ $prev_build =~ ^[0-9]{14}$ ]] || die "Invalid previous buildID in $prev: $prev_build"
  prev_url=$(xml_tag_attr "$prev" patch URL)
  [[ $prev_url == *-"$platform"-*.mar ]] || die "Previous feed platform mismatch in $prev: $prev_url"
  (( 10#$cur_build > 10#$prev_build )) || die "buildID regression for $platform: $cur_build <= $prev_build"
}

upload() { gh release upload "$tag" --repo "$repo" --clobber "$@"; }

# Collect the checksums of the source archive, both updates and, once built, both installers.
write_checksums() {
  cat "$@" | sort -k2,2 > "$dir/SHA256SUMS"
  test "$(wc -l < "$dir/SHA256SUMS")" -eq "$#" || die "Malformed checksum file among: $*"
}

if [[ $cmd == update ]]; then
  check_green_main
  if [[ $(gh release view "$tag" --repo "$repo" --json isDraft --jq .isDraft) == true ]]; then
    write_checksums "$dir/$src_tar.sha256" "$l_upd/$l_mar.sha256" "$m_upd/$m_mar.sha256"
    upload "$l_upd/$l_mar" "$l_upd/$l_mar.sha256" "$m_upd/$m_mar" "$m_upd/$m_mar.sha256" "$dir/SHA256SUMS"
    check_uploads
    gh release edit "$tag" --repo "$repo" --draft=false >/dev/null
  fi
  test "$(gh api "repos/$repo/git/ref/tags/$tag" --jq '.object.sha')" = "$sha" || die "Tag $tag does not point to $sha"
  verify_updates

  # Nostreka AI publishes to the same branch, so start again from its new head when a push loses the race.
  for attempt in 1 2 3; do
    feed="$work/feed-$attempt"
    git clone -q --depth=1 --branch "$branch" "$remote" "$feed"
    for pair in "Linux_x86_64-gcc3:$l_xml:linux-x64" "Darwin_aarch64-gcc3:$m_xml:darwin-arm64"; do
      IFS=: read -r target xml platform <<<"$pair"
      rel="updates/browser/$target/nostreka/update.xml"
      check_prev_feed "$feed/$rel" "$xml" "$platform"
      mkdir -p "$(dirname "$feed/$rel")"
      cp "$xml" "$feed/$rel"
      git -C "$feed" add "$rel"
    done
    git -C "$feed" diff --cached --quiet && break
    git -C "$feed" commit -q -S -m "Publish browser update manifests for $tag (${sha:0:10})"
    git -C "$feed" push -q "$remote" "HEAD:refs/heads/$branch" && break
    test "$attempt" -lt 3 || die "Could not push the update feed"
  done
  for pair in "Linux_x86_64-gcc3:$l_xml" "Darwin_aarch64-gcc3:$m_xml"; do
    rel="updates/browser/${pair%%:*}/nostreka/update.xml"
    gh api "repos/$repo/contents/$rel?ref=$branch" -H "Accept: application/vnd.github.raw+json" > "$work/check.xml"
    cmp "${pair#*:}" "$work/check.xml" || die "Readback mismatch for $rel on $branch"
  done
  echo "Browsers now receive $tag ($ver)."
  exit 0
fi

for f in "$l_inst" "$m_inst"; do
  test -s "$dir/$f" || die "Missing $dir/$f"
  test "$(awk '{print $2}' "$dir/$f.sha256")" = "$f" || die "Unexpected filename in $f.sha256"
  (cd "$dir" && "${sha256[@]}" -c "$f.sha256" >/dev/null) || die "Checksum mismatch: $dir/$f"
done
write_checksums "$dir/$src_tar.sha256" "$l_upd/$l_mar.sha256" "$m_upd/$m_mar.sha256" "$dir/$l_inst.sha256" "$dir/$m_inst.sha256"
upload "$dir/$l_inst" "$dir/$l_inst.sha256" "$dir/$m_inst" "$dir/$m_inst.sha256" "$dir/SHA256SUMS"
check_uploads
if [[ $repo == nostreka/nostreka ]]; then
  here=$(cd "$(dirname "$0")/../.." && pwd -P)
  "$here/homebrew/publish.sh" "$tag" "$ver" "$(awk '{print $1}' "$dir/$m_inst.sha256")" "$work/homebrew"
  "$here/arch/publish.sh" "$dir/$l_inst" "$sha" "$(awk '{print $1}' "$dir/$l_inst.sha256")" "$work/arch"
fi
echo "Published the $tag installers, Homebrew cask and Arch package."

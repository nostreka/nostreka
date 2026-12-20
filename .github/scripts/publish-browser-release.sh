#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Publish a locally built & signed two-platform browser release to GitHub Releases
# and, after Gecko redirect checks, promote the Arch package and both update feeds.
set -euo pipefail
shopt -s inherit_errexit 2>/dev/null || true
unset CDPATH

die() { echo "$*" >&2; exit 1; }

cmd=${1-}
tag=${2:-v0.1.0-alpha.17}
dir=${3:-build/archives}
case "$cmd" in
  release|promote) ;;
  *) echo "Usage: $0 <release|promote> [tag=v0.1.0-alpha.17] [archives-dir=build/archives]" >&2; exit 2 ;;
esac
[[ $tag != *$'\n'* && $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ && ${#tag} -le 128 ]] || {
  echo "Invalid browser tag: $tag" >&2
  exit 2
}

repo=${GITHUB_REPOSITORY:-nostreka/nostreka}
sha=${NOSTREKA_REVISION:-$(git rev-parse --verify HEAD)}
[[ $sha =~ ^[0-9a-f]{40}$ ]] || die "Expected 40-hex commit SHA: $sha"
if [[ $(uname -s) == Darwin ]]; then sha256=(shasum -a 256); else sha256=(sha256sum); fi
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
  run_json=$(gh api "repos/$repo/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=$sha&per_page=20" \
    | jq -c --arg sha "$sha" '
      [(.workflow_runs // [])[] | select(.event == "push" and .head_branch == "main" and .head_sha == $sha)]
      | sort_by(.run_number, (.run_attempt // 0), .id) | last // empty')
  test -n "$run_json" || die "No push CI run on main for $sha."
  jq -e '.status == "completed" and .conclusion == "success"' <<<"$run_json" >/dev/null || \
    die "Latest push CI run on main for $sha is not green."
}

verify_downloads() {
  local mode=$1 tmp="$work/readback" xml url mar size hash512 f
  test -s "$dir/SHA256SUMS" || die "Missing $dir/SHA256SUMS"
  rm -rf "$tmp" && mkdir -p "$tmp"
  curl --fail --location --silent --show-error --retry 3 --output "$tmp/SHA256SUMS" "${base_url}SHA256SUMS"
  cmp "$dir/SHA256SUMS" "$tmp/SHA256SUMS" || die "Published SHA256SUMS differs from $dir/SHA256SUMS"
  for xml in "$l_xml" "$m_xml"; do
    url=$(xml_tag_attr "$xml" patch URL)
    mar="${url#"$base_url"}"
    size=$(xml_tag_attr "$xml" patch size)
    hash512=$(xml_tag_attr "$xml" patch hashValue)
    curl --fail --location --silent --show-error --retry 3 --output "$tmp/$mar" "$url"
    test "$(size_of "$tmp/$mar")" = "$size" || die "Downloaded MAR size mismatch: $mar"
    test "$(sha512_of "$tmp/$mar")" = "$hash512" || die "Downloaded MAR sha512 mismatch: $mar"
    check_mar_header "$tmp/$mar" "$size"
    (cd "$tmp" && awk -v f="$mar" '$2 == f { ok=1; print } END { exit !ok }' "$dir/SHA256SUMS" | "${sha256[@]}" -c - >/dev/null) || \
      die "Downloaded MAR sha256 mismatch against SHA256SUMS: $mar"
  done
  if [[ $mode == all ]]; then
    for f in "$l_inst" "$m_inst" "$src_tar"; do
      curl --fail --location --silent --show-error --retry 3 --output "$tmp/$f" "${base_url}${f}"
    done
    (cd "$tmp" && "${sha256[@]}" -c "$dir/SHA256SUMS" >/dev/null) || die "Published release asset checksum mismatch"
  fi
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

if [[ $cmd == release ]]; then
  check_green_main
  if gh api "repos/$repo/git/ref/tags/$tag" >/dev/null 2>&1 ||
     gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
    die "Tag or release $tag already exists."
  fi
  for f in "$l_inst" "$m_inst" "$src_tar"; do
    test -s "$dir/$f" && test -s "$dir/$f.sha256" || die "Missing $dir/$f or $f.sha256"
    test "$(wc -l < "$dir/$f.sha256" | tr -d ' ')" -eq 1 || die "Malformed $f.sha256"
    test "$(awk '{print $2}' "$dir/$f.sha256")" = "$f" || die "Unexpected filename in $f.sha256"
    (cd "$dir" && "${sha256[@]}" -c "$f.sha256" >/dev/null) || die "Checksum mismatch: $dir/$f"
  done
  cat "$dir/$m_inst.sha256" "$dir/$l_inst.sha256" "$dir/$src_tar.sha256" \
    "$m_upd/$m_mar.sha256" "$l_upd/$l_mar.sha256" | sort -k2,2 > "$dir/SHA256SUMS"

  # Browser and AI tags share this repository, so list changes since the previous browser tag.
  prev=$(gh release list --repo "$repo" --limit 100 --json tagName \
    --jq '[.[].tagName | select(test("^v[0-9]"))][0] // ""')
  notes_from=()
  [[ -z $prev ]] || notes_from=(--notes-start-tag "$prev")
  gh release create "$tag" --repo "$repo" --target "$sha" --prerelease \
    --title "Nostreka $tag" --generate-notes ${notes_from[@]+"${notes_from[@]}"} \
    --notes "Official Nostreka browser prerelease $tag ($ver) from verified commit $sha. If you run Nostreka AI on this computer, read the [local host upgrade instructions](https://github.com/$repo/blob/$sha/HOST.md#keep-an-existing-installation) before enabling it." \
    "$dir/$l_inst" "$dir/$l_inst.sha256" "$dir/$m_inst" "$dir/$m_inst.sha256" \
    "$dir/$src_tar" "$dir/$src_tar.sha256" \
    "$l_upd/$l_mar" "$l_upd/$l_mar.sha256" "$m_upd/$m_mar" "$m_upd/$m_mar.sha256" \
    "$dir/SHA256SUMS"
  test "$(gh api "repos/$repo/git/ref/tags/$tag" --jq '.object.sha')" = "$sha" || die "Published tag $tag does not point to $sha"
  verify_downloads all
  echo "Published $tag ($sha) and verified all release downloads. Test Gecko redirects, then run: $0 promote $tag $dir"
  exit 0
fi

for v in GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL; do
  test -n "${!v-}" || die "Set $v before promote so local git email is not committed."
done
check_green_main
test "$(gh api "repos/$repo/git/ref/tags/$tag" --jq '.object.sha')" = "$sha" || die "Tag $tag does not point to $sha"
verify_downloads mar

remote=${NOSTREKA_GIT_REMOTE:-$(git remote get-url origin)}
branch=${BROWSER_UPDATES_BRANCH:-browser-updates}
git init -q -b __init__ "$work/repo"
if git -C "$work/repo" ls-remote --exit-code --heads "$remote" "$branch" >/dev/null 2>&1; then
  git -C "$work/repo" fetch --depth=1 "$remote" "refs/heads/$branch:refs/heads/$branch"
  git -C "$work/repo" checkout -q "$branch"
else
  git -C "$work/repo" checkout -q --orphan "$branch"
fi
check_prev_feed "$work/repo/updates/browser/Linux_x86_64-gcc3/nostreka/update.xml" "$l_xml" linux-x64
check_prev_feed "$work/repo/updates/browser/Darwin_aarch64-gcc3/nostreka/update.xml" "$m_xml" darwin-arm64
if [[ $repo == nostreka/nostreka ]]; then
  checksum=$(awk -v file="$l_inst" '$2 == file { print $1 }' "$dir/SHA256SUMS")
  "$(dirname "$0")/../../arch/publish.sh" "$dir/$l_inst" "$sha" "$checksum" "$work/arch"
  mac_checksum=$(awk -v file="$m_inst" '$2 == file { print $1 }' "$dir/SHA256SUMS")
  "$(dirname "$0")/../../homebrew/publish.sh" "$tag" "$ver" "$mac_checksum" "$work/homebrew"
fi
for pair in "Linux_x86_64-gcc3:$l_xml" "Darwin_aarch64-gcc3:$m_xml"; do
  rel="updates/browser/${pair%%:*}/nostreka/update.xml"
  mkdir -p "$work/repo/$(dirname "$rel")"
  cp "${pair#*:}" "$work/repo/$rel"
done
git -C "$work/repo" add updates/browser/Linux_x86_64-gcc3/nostreka/update.xml updates/browser/Darwin_aarch64-gcc3/nostreka/update.xml
if ! git -C "$work/repo" diff --cached --quiet; then
  git -C "$work/repo" commit -q -S -m "Publish browser update manifests for $tag (${sha:0:10})"
  git -C "$work/repo" push "$remote" "HEAD:refs/heads/$branch"
fi
for pair in "Linux_x86_64-gcc3:$l_xml" "Darwin_aarch64-gcc3:$m_xml"; do
  rel="updates/browser/${pair%%:*}/nostreka/update.xml"
  gh api "repos/$repo/contents/$rel?ref=$branch" -H "Accept: application/vnd.github.raw+json" > "$work/check.xml"
  cmp "${pair#*:}" "$work/check.xml" || die "Readback mismatch for $rel on $branch"
done
echo "Promoted both update.xml manifests to $branch and verified readback."

#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Publish a locally built & signed two-platform browser release to GitHub Releases
# and, as a separate step after Gecko redirect checks, promote both update.xml files
# to the browser-updates branch.
set -euo pipefail
unset CDPATH

cmd=${1-}
tag=${2:-v0.1.0-alpha.2}
dir=${3:-build/archives}
case "$cmd" in
  release|promote) ;;
  *) echo "Usage: $0 <release|promote> [tag=v0.1.0-alpha.2] [archives-dir=build/archives]" >&2; exit 2 ;;
esac
[[ $tag =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$ ]] || { echo "Invalid tag: $tag" >&2; exit 2; }

repo=${GITHUB_REPOSITORY:-nostreka/nostreka}
sha=${NOSTREKA_REVISION:-$(git rev-parse --verify HEAD)}
[[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo "Expected 40-hex commit SHA: $sha" >&2; exit 1; }
if [[ $(uname -s) == Darwin ]]; then sha256=(shasum -a 256); else sha256=(sha256sum); fi
dir=$(cd "$dir" && pwd -P)
work=$(mktemp -d "${TMPDIR:-/tmp}/nostreka-browser-pub.XXXXXX")
trap 'rm -rf "$work"' EXIT

xml_attr() { sed -nE "s/.* $2=[\"']([^\"']+)[\"'].*/\1/p" "$1" | head -n 1; }
sha512_of() { openssl dgst -sha512 -r "$1" | awk '{print $1}'; }
size_of() { wc -c < "$1" | tr -d ' '; }

l_upd="$dir/updates/browser/Linux_x86_64-gcc3/nostreka"
m_upd="$dir/updates/browser/Darwin_aarch64-gcc3/nostreka"
l_xml="$l_upd/update.xml"
m_xml="$m_upd/update.xml"
test -s "$l_xml" && test -s "$m_xml"

ver=$(xml_attr "$l_xml" appVersion)
test -n "$ver" && test "$ver" = "$(xml_attr "$m_xml" appVersion)" || { echo "Mismatched appVersion in update.xml." >&2; exit 1; }

base_url="https://github.com/$repo/releases/download/$tag/"
check_manifest() {
  local xml=$1 upd=$2 url mar
  url=$(xml_attr "$xml" URL)
  test "$(xml_attr "$xml" hashFunction)" = sha512
  [[ $url == "$base_url"*.mar ]] || { echo "Unexpected MAR URL in $xml: $url" >&2; exit 1; }
  mar="${url#"$base_url"}"
  [[ $mar != */* ]] && test -s "$upd/$mar"
  (cd "$upd" && "${sha256[@]}" -c "$mar.sha256" >/dev/null)
  test "$(size_of "$upd/$mar")" = "$(xml_attr "$xml" size)"
  test "$(sha512_of "$upd/$mar")" = "$(xml_attr "$xml" hashValue)"
  printf '%s\n' "$mar"
}

l_mar=$(check_manifest "$l_xml" "$l_upd")
m_mar=$(check_manifest "$m_xml" "$m_upd")
l_inst="nostreka-$ver-linux-x64.tar.gz"
m_inst="nostreka-$ver-darwin-arm64.dmg"
src_tar="nostreka-$sha-source.tar"

verify_downloads() {
  local mode=${1:-mar} tmp="$work/readback" url mar
  rm -rf "$tmp" && mkdir -p "$tmp"
  for xml in "$l_xml" "$m_xml"; do
    url=$(xml_attr "$xml" URL)
    mar="${url#"$base_url"}"
    curl --fail --location --silent --show-error --retry 3 --output "$tmp/$mar" "$url"
    test "$(size_of "$tmp/$mar")" = "$(xml_attr "$xml" size)"
    test "$(sha512_of "$tmp/$mar")" = "$(xml_attr "$xml" hashValue)"
  done
  if [[ $mode == all ]]; then
    for f in "$l_inst" "$m_inst" "$src_tar" SHA256SUMS; do
      curl --fail --location --silent --show-error --retry 3 --output "$tmp/$f" "${base_url}${f}"
    done
    cmp "$dir/SHA256SUMS" "$tmp/SHA256SUMS"
    (cd "$tmp" && "${sha256[@]}" -c "$dir/SHA256SUMS")
  elif [[ -s "$dir/SHA256SUMS" ]]; then
    curl --fail --location --silent --show-error --retry 3 --output "$tmp/SHA256SUMS" "${base_url}SHA256SUMS"
    cmp "$dir/SHA256SUMS" "$tmp/SHA256SUMS"
    (cd "$tmp" && grep -E '\.mar$' "$dir/SHA256SUMS" | "${sha256[@]}" -c -)
  fi
}

if [[ $cmd == release ]]; then
  main_sha=$(gh api "repos/$repo/git/ref/heads/main" --jq '.object.sha')
  if [[ $main_sha != "$sha" ]]; then
    status=$(gh api "repos/$repo/compare/$sha...$main_sha" --jq '.status')
    [[ $status == ahead || $status == identical ]] || { echo "$sha is not on main." >&2; exit 1; }
  fi
  green=$(gh api "repos/$repo/actions/workflows/ci.yml/runs?branch=main&head_sha=$sha&status=completed&per_page=20" \
    | jq -r '[.workflow_runs[] | select(.conclusion == "success") | .id][0] // empty')
  test -n "$green" || { echo "No successful CI run on main for $sha." >&2; exit 1; }
  if gh api "repos/$repo/git/ref/tags/$tag" >/dev/null 2>&1 ||
     gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
    echo "Tag or release $tag already exists." >&2
    exit 1
  fi
  (cd "$dir" && "${sha256[@]}" -c "$l_inst.sha256" "$m_inst.sha256" "$src_tar.sha256")
  cat "$dir/$m_inst.sha256" "$dir/$l_inst.sha256" "$dir/$src_tar.sha256" \
    "$m_upd/$m_mar.sha256" "$l_upd/$l_mar.sha256" | sort -k2,2 > "$dir/SHA256SUMS"

  gh release create "$tag" --repo "$repo" --target "$sha" --prerelease \
    --title "Nostreka $tag" \
    --notes "Official Nostreka browser prerelease $tag ($ver) from verified commit $sha." \
    "$dir/$l_inst" "$dir/$l_inst.sha256" "$dir/$m_inst" "$dir/$m_inst.sha256" \
    "$dir/$src_tar" "$dir/$src_tar.sha256" \
    "$l_upd/$l_mar" "$l_upd/$l_mar.sha256" "$m_upd/$m_mar" "$m_upd/$m_mar.sha256" \
    "$dir/SHA256SUMS"
  test "$(gh api "repos/$repo/git/ref/tags/$tag" --jq '.object.sha')" = "$sha"
  verify_downloads all
  echo "Published $tag ($sha) and verified all release downloads. Test Gecko redirects, then run: $0 promote $tag $dir"
  exit 0
fi

verify_downloads mar
remote=${NOSTREKA_GIT_REMOTE:-$(git remote get-url origin)}
branch=${BROWSER_UPDATES_BRANCH:-browser-updates}
git init -q "$work/repo"
if git -C "$work/repo" ls-remote --exit-code --heads "$remote" "$branch" >/dev/null 2>&1; then
  git -C "$work/repo" fetch --depth=1 "$remote" "refs/heads/$branch:refs/heads/$branch"
  git -C "$work/repo" checkout -q "$branch"
else
  git -C "$work/repo" checkout -q --orphan "$branch"
fi
for pair in "Linux_x86_64-gcc3:$l_xml" "Darwin_aarch64-gcc3:$m_xml"; do
  rel="updates/browser/${pair%%:*}/nostreka/update.xml"
  mkdir -p "$work/repo/$(dirname "$rel")"
  cp "${pair#*:}" "$work/repo/$rel"
done
git -C "$work/repo" add updates/browser/Linux_x86_64-gcc3/nostreka/update.xml updates/browser/Darwin_aarch64-gcc3/nostreka/update.xml
if ! git -C "$work/repo" diff --cached --quiet; then
  git -C "$work/repo" commit -q -m "Publish browser update manifests for $tag (${sha:0:10})"
  git -C "$work/repo" push "$remote" "HEAD:refs/heads/$branch"
fi
for pair in "Linux_x86_64-gcc3:$l_xml" "Darwin_aarch64-gcc3:$m_xml"; do
  rel="updates/browser/${pair%%:*}/nostreka/update.xml"
  gh api "repos/$repo/contents/$rel?ref=$branch" -H "Accept: application/vnd.github.raw+json" > "$work/check.xml"
  cmp "${pair#*:}" "$work/check.xml"
done
echo "Promoted both update.xml manifests to $branch and verified readback."

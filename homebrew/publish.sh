#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Render or publish the macOS Homebrew cask for a verified Nostreka browser release.
set -euo pipefail
shopt -s inherit_errexit 2>/dev/null || true
unset CDPATH

die() { echo "$*" >&2; exit 1; }

render_only=0
if [[ ${1-} == --render ]]; then
  render_only=1
  shift
fi

tag=${1:?expected browser release tag (e.g. v0.1.0-alpha.8)}
ver=${2:?expected browser appVersion (e.g. 0.1a8)}
checksum=${3:?expected darwin-arm64 DMG SHA-256}
out=${4-}

[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || die "Invalid browser tag: $tag"
[[ $ver =~ ^[0-9a-z.]+$ ]] || die "Invalid appVersion: $ver"
[[ $checksum =~ ^[0-9a-f]{64}$ ]] || die "Invalid SHA-256 checksum: $checksum"

render_cask() {
  cat <<EOF
cask "nostreka" do
  version "${tag#v},${ver}"
  sha256 "${checksum}"

  url "https://github.com/nostreka/nostreka/releases/download/v#{version.csv.first}/nostreka-#{version.csv.second}-darwin-arm64.dmg"
  name "Nostreka"
  desc "Desktop browser for working with coding agents"
  homepage "https://nostreka.com/"

  livecheck do
    url "https://raw.githubusercontent.com/nostreka/nostreka/browser-updates/updates/browser/Darwin_aarch64-gcc3/nostreka/update.xml"
    strategy :xml do |xml|
      xml.get_elements("//update").filter_map do |item|
        app_version = item.attributes["appVersion"]
        patch_url = item.elements["patch"]&.attributes&.[]("URL")
        tag = patch_url&.[](%r{/download/v([^/]+)/}, 1)
        next if tag.blank? || app_version.blank?

        "#{tag},#{app_version}"
      end
    end
  end

  auto_updates true
  depends_on arch: :arm64
  depends_on :macos

  app "Nostreka.app"
  command_wrapper "nostreka",
                  executable: "#{appdir}/Nostreka.app/Contents/MacOS/nostreka"

  uninstall quit: "org.nostreka.browser.nostreka"

  zap trash: [
        "~/Library/Application Support/nostreka",
        "~/Library/Caches/Mozilla/updates/Applications/Nostreka",
        "~/Library/Caches/nostreka",
        "~/Library/Preferences/org.nostreka.browser.nostreka.plist",
        "~/Library/Saved Application State/org.nostreka.browser.nostreka.savedState",
      ],
      rmdir: "~/Library/Caches/Mozilla"
end
EOF
}

if (( render_only )); then
  if [[ -n $out ]]; then
    mkdir -p "$(dirname "$out")"
    render_cask > "$out"
  else
    render_cask
  fi
  exit 0
fi

for v in GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL; do
  test -n "${!v-}" || die "Set $v before publishing the Homebrew cask."
done

tap_repo=${HOMEBREW_TAP_REPO:-nostreka/homebrew-tap}
tap_remote=${HOMEBREW_TAP_REMOTE:-https://github.com/$tap_repo.git}
tap_branch=${HOMEBREW_TAP_BRANCH:-main}
work=${out:-$(mktemp -d "${TMPDIR:-/tmp}/nostreka-brew-pub.XXXXXX")}
cleanup=0
if [[ -z $out ]]; then cleanup=1; fi
if (( cleanup )); then trap 'rm -rf "$work"' EXIT; else mkdir -p "$work"; fi

git init -q -b __init__ "$work/tap"
if git -C "$work/tap" ls-remote --exit-code --heads "$tap_remote" "$tap_branch" >/dev/null 2>&1; then
  git -C "$work/tap" fetch --depth=1 "$tap_remote" "refs/heads/$tap_branch:refs/heads/$tap_branch"
  git -C "$work/tap" checkout -q "$tap_branch"
else
  git -C "$work/tap" checkout -q --orphan "$tap_branch"
fi

mkdir -p "$work/tap/Casks"
render_cask > "$work/tap/Casks/nostreka.rb"
git -C "$work/tap" add Casks/nostreka.rb
if ! git -C "$work/tap" diff --cached --quiet; then
  git -C "$work/tap" commit -q -S -m "Update nostreka cask to $tag ($ver)"
  git -C "$work/tap" push "$tap_remote" "HEAD:refs/heads/$tap_branch"
fi

gh api "repos/$tap_repo/contents/Casks/nostreka.rb?ref=$tap_branch" \
  -H "Accept: application/vnd.github.raw+json" > "$work/check.rb"
cmp "$work/tap/Casks/nostreka.rb" "$work/check.rb" || die "Readback mismatch for Casks/nostreka.rb on $tap_repo"
echo "Published Homebrew cask $tag ($ver) to $tap_repo and verified readback."

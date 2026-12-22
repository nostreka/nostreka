#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Put a generated source tree (Zen or its engine/) back to its committed sources, so a changed
# patch or a removed file leaves nothing behind. Ignored build output stays. The files that were
# there before remain available in refs/nostreka/previous.
set -euo pipefail
tree=$1
[[ -n $(git -C "$tree" status --porcelain) ]] || exit 0
export GIT_AUTHOR_NAME=Builder GIT_AUTHOR_EMAIL=build@example.invalid
export GIT_COMMITTER_NAME=Builder GIT_COMMITTER_EMAIL=build@example.invalid
index="$tree/.git/nostreka-index"
cp "$tree/.git/index" "$index"
GIT_INDEX_FILE=$index git -C "$tree" add -A
saved=$(GIT_INDEX_FILE=$index git -C "$tree" write-tree)
rm -f "$index"
saved=$(git -C "$tree" commit-tree "$saved" -p HEAD -m "Generated files before the next preparation")
git -C "$tree" update-ref --create-reflog refs/nostreka/previous "$saved"
git -C "$tree" checkout --quiet -- .
git -C "$tree" clean -fdq

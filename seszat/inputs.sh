#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail

cd "$(dirname "$0")/.."
export LC_ALL=C
if [[ $(uname -s) == Darwin ]]; then sha=(shasum -a 256); else sha=(sha256sum); fi
"${sha[@]}" build-seszat.sh overlay/nostreka/nostreka.svg \
  seszat/{t3.rev,*.patch,inputs.sh,notices.py,OBJC2-LICENSE,tools/package{,-lock}.json}

#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
cd "$(dirname "$0")/.."
export LC_ALL=C
if [[ $(uname -s) == Darwin ]]; then sha=(shasum -a 256); else sha=(sha256sum); fi
if [[ ${1-} == --client ]]; then
  "${sha[@]}" build-seszat.sh seszat/{SHA256SUMS,cache.py,inputs.sh,stage.py,T3-LICENSE,werift-LICENSE,werift.patch,client/package{,-lock}.json} \
    LICENSE TRADEMARK.md seszat/changes.mjs .github/scripts/changelog-feed.mjs docs/changelog/index.html ai-release.mjs updates/nostreka-ai.pub.pem \
    host/notices.py host/licenses/*/* host/Cargo.{toml,lock} host/src/*.rs host/src/*/*.rs \
    client/*.mjs client/build-view.js client/remote-tabs.sha256 client/package{,-lock}.json client/t3/* client/view/* \
    overlay/src/zen/images/tet*.svg shared/{seszat,providers,management,answer,remote,notify,media,routes,transport,control,channel,direct-tcp,storage-protocol,browser-protocol,spaces,file-ref}.mjs
  exit 0
fi
"${sha[@]}" build-seszat.sh seszat/{SHA256SUMS,cache.py,standalone.patch,werift.patch,inputs.sh,stage.py,launcher,tools/package{,-lock}.json} tasks/SHA256SUMS
if [[ ${1-} == --engine ]]; then
  if [[ $(uname -s) == Darwin ]]; then native=darwin-arm64; else native=linux-x64; fi
  printf '# builder %s, target %s\n' "$native" "${SESZAT_TARGET:-$native}"
  for tool in node npm pnpm; do
    version=$("$tool" --version)
    printf '# %s %s\n' "$tool" "$version"
  done
else
  defaults_files=()
  if [[ -d defaults ]]; then
    while IFS= read -r file; do
      defaults_files+=("$file")
    done < <(find defaults -type f | LC_ALL=C sort)
  fi
  "${sha[@]}" LICENSE TRADEMARK.md seszat/{1password-LICENSE,T3-LICENSE,werift-LICENSE,COPYING,COPYING.LESSER,changes.mjs} .github/scripts/changelog-feed.mjs docs/changelog/index.html \
    host/notices.py host/licenses/*/* host/macos/* host/Cargo.{toml,lock} host/src/*.rs host/src/*/*.rs ai-release.mjs HOST.md \
    client/*.mjs client/build-view.js client/remote-tabs.sha256 client/package{,-lock}.json client/t3/* client/view/* \
    web/*.mjs web/page/* overlay/nostreka/nostreka.svg overlay/src/zen/images/tet*.svg \
    browser/{broker,main,onepassword,onepassword-read,runtime,worker}.mjs connect/{*.mjs,OWNER.md,README.md} \
    overlay/src/zen/urlbar/NostrekaConnect.sys.mjs shared/*.mjs storage/*.mjs tet/{*.mjs,LICENSE-Nod,NOTICE} \
    "${defaults_files[@]}"
fi

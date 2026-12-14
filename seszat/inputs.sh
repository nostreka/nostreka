#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
cd "$(dirname "$0")/.."
export LC_ALL=C
if [[ $(uname -s) == Darwin ]]; then sha=(shasum -a 256); else sha=(sha256sum); fi
"${sha[@]}" build-seszat.sh seszat/{SHA256SUMS,standalone.patch,inputs.sh,stage.py,launcher,tools/package{,-lock}.json}
if [[ ${1-} != --engine ]]; then
  "${sha[@]}" LICENSE TRADEMARK.md seszat/{T3-LICENSE,COPYING,COPYING.LESSER} \
    local-session.py nostreka-ai HOST.md client/*.mjs client/build-view.js client/package{,-lock}.json client/t3/* client/view/* \
    web/*.mjs web/page/* overlay/nostreka/nostreka.svg overlay/src/zen/images/tet*.svg \
    connect/{owner.mjs,OWNER.md,README.md} \
    overlay/src/zen/urlbar/NostrekaConnect.sys.mjs shared/*.mjs tet/{*.mjs,LICENSE-Nod,NOTICE}
fi

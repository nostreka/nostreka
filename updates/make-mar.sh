#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail

# Called on the complete, signed staging tree. The signing key stays out of
# both the browser build (including the Linux container) and its payload.
engine=$1
image=$2
out=$3
obj="$engine/obj-nostreka"
cert="$engine/toolkit/mozapps/update/updater/nostreka.der"
db=${NOSTREKA_MAR_DATABASE:?Set NOSTREKA_MAR_DATABASE to an absolute NSS database directory}
nickname=${NOSTREKA_MAR_NICKNAME:?Set NOSTREKA_MAR_NICKNAME to the signing certificate nickname}
channel=${NOSTREKA_UPDATE_CHANNEL:-nostreka}
[[ $channel =~ ^[a-z0-9][a-z0-9._-]{0,63}$ && $channel != default ]] || {
  echo "Invalid NOSTREKA_UPDATE_CHANNEL: $channel" >&2
  exit 1
}
[[ $db == /* && -d $db && -s $cert ]] || { echo "Check the NSS directory and build certificate." >&2; exit 1; }
if [[ -d "$image/Contents/Resources" ]]; then
  resources="$image/Contents/Resources"
  target=Darwin_aarch64-gcc3
else
  resources=$image
  target=Linux_x86_64-gcc3
fi
grep -qx "MOZ_VERIFY_MAR_SIGNATURE = 1" "$obj/config/autoconf.mk"
grep -qx "MAR_CHANNEL_ID = $channel" "$obj/config/autoconf.mk"
grep -qx "MOZ_UPDATE_CHANNEL = $channel" "$obj/config/autoconf.mk"
grep -qx "ACCEPTED_MAR_CHANNEL_IDS = $channel" "$obj/config/autoconf.mk"
python3 -B "$(dirname "$0")/check-build.py" "$image" "$cert"
certutil -d "sql:$db" -L -n "$nickname" -r | cmp "$cert" - || {
  echo "The signing certificate does not match the pinned Nostreka certificate." >&2
  exit 1
}
if [[ ${4-} == --check ]]; then exit 0; fi

work=$(mktemp -d "$out/.mar.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
export MAR="$obj/dist/host/bin/mar" MAR_CHANNEL_ID="$channel"
MOZ_PRODUCT_VERSION=$(sed -n 's/^Version=//p' "$resources/application.ini")
export MOZ_PRODUCT_VERSION
bash "$engine/tools/update-packaging/make_full_update.sh" -q "$work/complete.mar" "$image" "$channel"

signmar() {
  LD_LIBRARY_PATH="$obj/dist/bin" DYLD_LIBRARY_PATH="$obj/dist/bin" "$obj/dist/bin/signmar" "$@"
}
signmar -d "sql:$db" -n "$nickname" -s "$work/complete.mar" "$work/signed.mar"
if [[ $target == Darwin_* ]]; then
  signmar -D "$cert" -v "$work/signed.mar"
else
  signmar -d "sql:$db" -n "$nickname" -v "$work/signed.mar"
fi
python3 "$(dirname "$0")/manifest.py" "$image" "$resources" "$target" "$work/signed.mar" "$out"

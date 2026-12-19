// SPDX-License-Identifier: MPL-2.0
// Only the packaged settings editor imports this bridge. No WebChannel or page messages.
export const { guidanceDrafts } = ChromeUtils.importESModule("resource:///modules/Nostreka.sys.mjs");

export let call;
export function bindLibrary(handler) {
  call = handler;
}

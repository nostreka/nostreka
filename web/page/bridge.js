// SPDX-License-Identifier: MPL-2.0
export let guidanceDrafts;
let handle;
let receive;

export function bind(handler, storage) { handle = handler; guidanceDrafts = storage; }
// The web page has neither an address nor a tab to name for each screen.
export function place() {}
export function call(method, params = {}) { return handle(method, params); }
export function subscribe(observer) { receive = observer; }
export function publish(update) { receive?.(update); }

export function forgetGuidance(storage, keys, grant) {
  const prefix = "nostreka.guidance.";
  for (const key of keys) {
    if (!key.startsWith(prefix + "[")) continue;
    const [, , editor, contact] = JSON.parse(key.slice(prefix.length));
    if (!grant || grant === editor || grant === contact) storage.removeItem(key);
  }
}

function applyFields(previous, { set, remove, append }) {
  const next = { ...previous, ...set };
  for (const key of remove ?? []) delete next[key];
  if (append) next.text += append;
  return next;
}

export function applyViewDelta(state, version, delta) {
  if (!state || delta.base !== version) return;
  const next = applyFields(state, delta);
  if (delta.order || delta.rows) {
    next.messages = delta.order ? delta.order.map(i => state.messages[i]) : state.messages.slice();
    for (const [i, patch] of delta.rows ?? []) next.messages[i] = applyFields(next.messages[i], patch);
  }
  return next;
}

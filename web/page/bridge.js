// SPDX-License-Identifier: MPL-2.0
let handle;
let receive;

export function bind(handler) { handle = handler; }
export function call(method, params = {}) { return handle(method, params); }
export function subscribe(observer) { receive = observer; }
export function publish(update) { receive?.(update); }

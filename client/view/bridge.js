// SPDX-License-Identifier: MPL-2.0
const waiting = new Map();
const observers = new Set();
let generation = 0;

export function subscribe(observer) {
  observers.add(observer);
  return () => observers.delete(observer);
}

export async function call(method, params = {}) {
  if (method === "attachFiles" || (method === "respond" && params.files?.length)) {
    const active = generation;
    const files = [];
    for (const file of params.files) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (active !== generation) throw new DOMException("View changed", "AbortError");
      files.push({ name: file.name, mime: file.type || "application/octet-stream", base64: bytes.toBase64() });
    }
    params = { ...params, files };
  }
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    waiting.set(requestId, { resolve, reject });
    const detail = JSON.stringify({ id: "nostreka", message: { requestId, method, params } });
    window.dispatchEvent(new CustomEvent("WebChannelMessageToChrome", { detail }));
  });
}

window.addEventListener("WebChannelMessageToContent", event => {
  const envelope = typeof event.detail === "string" ? JSON.parse(event.detail) : event.detail;
  if (envelope?.id !== "nostreka") return;
  const { requestId, error, value, event: update } = envelope.message;
  if (requestId) {
    const pending = waiting.get(requestId);
    waiting.delete(requestId);
    if (error) pending?.reject(Object.assign(new Error(error), { status: envelope.message.status }));
    else pending?.resolve(value);
  } else if (update) {
    if (update.type === "clear" || update.type === "open") generation++;
    if (update.type === "clear") {
      for (const pending of waiting.values()) pending.reject(new Error("Access ended."));
      waiting.clear();
    }
    for (const observer of observers) observer(update);
  }
});

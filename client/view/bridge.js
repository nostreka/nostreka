// SPDX-License-Identifier: MPL-2.0
export const guidanceDrafts = {
  getItem(key) { try { return sessionStorage.getItem(key); } catch { return null; } },
  setItem(key, value) { sessionStorage.setItem(key, value); },
  removeItem(key) { sessionStorage.removeItem(key); },
};

// A missing editor can mean a temporary disconnect. Only Zen confirms revocation or lock.
function forgetGuidance(grant) {
  const prefix = "nostreka.guidance.";
  for (const key of Object.keys(sessionStorage)) {
    if (!key.startsWith(prefix + "[")) continue;
    const editor = JSON.parse(key.slice(prefix.length))[2];
    if (editor !== "local" && (grant === null || editor === grant)) guidanceDrafts.removeItem(key);
  }
}

const waiting = new Map();
const observers = new Set();
let generation = 0;

export function subscribe(observer) {
  observers.add(observer);
  return () => observers.delete(observer);
}

// With Cmd or Ctrl a screen opens in a tab of its own, like a link.
const screens = new Set(["openSpace", "openSpaces", "openTask", "openRef"]);

// Tells the browser where the person is on a screen, for the address and the name of its tab.
// `inner` when Back first returns to the start of this page.
let told;
export function place(path, title, inner = false) {
  const next = JSON.stringify([generation, path, title, inner]);
  if (told === next) return;
  told = next;
  call("place", { path, title, inner }).catch(() => {});
}

export async function call(method, params = {}) {
  const { event } = globalThis;
  if (screens.has(method) && (event?.metaKey || event?.ctrlKey)) params = { ...params, separate: true };
  if (method === "spaceFilesUploadChunk") {
    const { file, ...metadata } = params;
    const active = generation;
    const base64 = new Uint8Array(await file.arrayBuffer()).toBase64();
    if (generation !== active) throw new DOMException("View changed", "AbortError");
    params = { ...metadata, base64 };
  }
  if (method === "attachFiles" || (["respond", "dictate"].includes(method) && params.files?.length)) {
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
    if (update.type === "guidanceAccess" && update.revoked !== undefined) forgetGuidance(update.revoked);
    if (update.type === "clear" || update.type === "open") generation++;
    if (update.type === "clear") {
      for (const pending of waiting.values()) pending.reject(new Error("Access ended."));
      waiting.clear();
    }
    for (const observer of observers) observer(update);
  }
});

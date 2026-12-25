// SPDX-License-Identifier: MPL-2.0
// Server-rendered media of one host: a server browser tab's preview stream and
// device-hub screens. The bearer only authenticates HTTP to the host. A socket
// carries a short-lived media ticket instead. The host checks the environment
// owner and the session's scopes on every route.
import { endpoint, fail } from "./seszat.mjs";

const openTimeout = 30_000;
const maxScreenshot = 32 * 1024 * 1024;

const name = (value, max = 256) => typeof value === "string" && value.length > 0 && value.length <= max;

function device({ hostId, deviceId, platform, threadId, tabId }) {
  const hub = platform === "ios" ? "serve-sim" : platform === "android" ? "serve-emu" : null;
  // The iOS ID is also a path segment.
  if (!hub || !name(deviceId) || deviceId === "." || deviceId === ".." ||
      (hostId !== undefined && !name(hostId, 128)) || threadId !== undefined || tabId !== undefined) {
    fail(400, "Invalid device.");
  }
  return { hub, query: { ...(hostId !== undefined && { hostId }), device: deviceId } };
}

// The only sockets a caller or a Connect peer can open.
function route(input, remote) {
  const { threadId, tabId, interactive = true, platform, hostId, deviceId } = input ?? {};
  if (platform === undefined) {
    // Delegated thread IDs embed their command ID and have no fixed length.
    if (!name(threadId, 2048) || !name(tabId, 128) || typeof interactive !== "boolean" ||
        hostId !== undefined || deviceId !== undefined) fail(400, "Invalid media stream.");
    const query = { threadId, tabId, interactive: String(interactive) };
    if (input.render === "gecko-v1") query.render = input.render;
    // Keep Connect's half-scale scroll frames small enough for its 96 KiB window.
    const { maxWidth, maxHeight } = input;
    if ([maxWidth, maxHeight].every(n => Number.isSafeInteger(n) && n > 0)) {
      const scale = Math.min(1, (remote ? 1280 : 2560) / Math.max(maxWidth, maxHeight));
      query.maxWidth = Math.max(1, Math.round(maxWidth * scale));
      query.maxHeight = Math.max(1, Math.round(maxHeight * scale));
      query.quality = remote ? 72 : 80;
    }
    return { path: "/api/preview-stream/ws", query };
  }
  const { hub, query } = device(input);
  if (platform === "android") return { path: `/api/device-hub/vendor/${hub}/ws`, query: { ...query, video: "0" } };
  return { path: `/api/device-hub/vendor/${hub}/helper/ws`, query, prime: query };
}

function access(host) {
  if (host?.auth?.type !== "bearer" || !host.auth.token) fail(400, "Missing host session.");
  const base = endpoint(host.url, host.local);
  const call = (path, query, init) => (host.fetch ?? fetch)(base + path + (query ? "?" + new URLSearchParams(query) : ""), {
    ...init, headers: { Authorization: "Bearer " + host.auth.token }, credentials: "omit", redirect: "error",
  });
  return { base, call };
}

function refused(response, message) {
  void response.body?.cancel().catch(() => {});
  fail([401, 403].includes(response.status) ? 403 : response.status === 404 ? 404 : 503, message);
}

// A WebSocket-like view. Its events wait for the first listener: the caller
// receives it after the upgrade, and the host may send frames in that same tick.
// The preview host sends the next frame only after the viewer's ack, so a lost
// first frame would stall the stream.
export function mediaSocket(transmit, stop) {
  let held = [], heldBytes = 0, flushing = false;
  const socket = Object.assign(new EventTarget(), {
    readyState: 1, binaryType: "arraybuffer",
    send(data) {
      if (socket.readyState !== 1) throw new DOMException("The socket is not open.", "InvalidStateError");
      if (typeof data !== "string" && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
        throw new TypeError("Send text or bytes.");
      }
      transmit(data);
    },
    close() {
      if (socket.readyState === 3) return;
      stop();
      end(1000, "");
    },
  });
  const listen = socket.addEventListener.bind(socket);
  socket.addEventListener = (...args) => {
    listen(...args);
    if (!held || flushing) return;
    flushing = true;
    queueMicrotask(() => {
      for (const event of held) socket.dispatchEvent(event);
      held = null;
    });
  };
  const emit = event => held ? held.push(event) : socket.dispatchEvent(event);
  function end(code, reason) {
    if (socket.readyState === 3) return;
    socket.readyState = 3;
    if (code === 1006) emit(new Event("error"));
    emit(Object.assign(new Event("close"), { code, reason, wasClean: code !== 1006 }));
  }
  return {
    socket, end,
    receive(data) {
      if (socket.readyState !== 1) return;
      if (held) {
        heldBytes += typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
        if (held.length >= 128 || heldBytes > maxScreenshot) {
          held.length = 0;
          end(1009, "");
          stop();
          return;
        }
      }
      emit(new MessageEvent("message", { data }));
    },
  };
}

// The helper starts capturing for its first stream reader, and its input socket needs that.
// A Simlock host has no MJPEG stream (404) and takes input without one.
async function prime(call, { hostId, device }, signal) {
  const done = new AbortController();
  try {
    const response = await call(`/api/device-hub/vendor/serve-sim/helper/${encodeURIComponent(device)}/stream.mjpeg`,
      hostId === undefined ? null : { hostId }, { signal: AbortSignal.any([signal, done.signal]) });
    if (response.status === 404) return;
    if (!response.ok) refused(response, "The simulator is unavailable.");
    const first = await response.body?.getReader().read().catch(() => null);
    if (!first?.value?.length) fail(503, "The simulator is unavailable.");
  } finally {
    done.abort();
  }
}

function connect(address, signal, opening) {
  return new Promise((resolve, reject) => {
    let view;
    const ws = new WebSocket(address);
    ws.binaryType = "arraybuffer";
    const stop = () => {
      signal?.removeEventListener("abort", stop);
      ws.close();
      if (view) view.end(1000, "");
      else reject(opening.reason);
    };
    opening.addEventListener("abort", stop, { once: true });
    ws.addEventListener("open", () => {
      opening.removeEventListener("abort", stop);
      signal?.addEventListener("abort", stop, { once: true });
      view = mediaSocket(data => ws.send(data), () => {
        signal?.removeEventListener("abort", stop);
        ws.close();
      });
      resolve(view.socket);
    });
    ws.addEventListener("message", ({ data }) => view?.receive(data));
    ws.addEventListener("close", ({ code, reason }) => {
      opening.removeEventListener("abort", stop);
      signal?.removeEventListener("abort", stop);
      // A refused upgrade can name the address. Never pass it on.
      if (view) view.end(code, reason);
      else reject(Object.assign(new Error("The media stream is unavailable."), { status: 503 }));
    });
  });
}

// Opens a preview stream `{ threadId, tabId, interactive, maxWidth, maxHeight }` or a device's input
// socket `{ hostId, deviceId, platform }`. Resolves with an open socket.
export async function openMedia(host, input, signal, remote = false) {
  const { path, query, prime: helper } = route(input, remote);
  const { base, call } = access(host);
  const opening = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(openTimeout)]);
  if (helper) await prime(call, helper, opening);
  const response = await call("/api/auth/websocket-ticket/media", null, { method: "POST", signal: opening });
  if (!response.ok) refused(response, "Media access is unavailable.");
  const { ticket } = await response.json().catch(() => ({}));
  if (!name(ticket, 4096)) fail(503, "Media access is unavailable.");
  opening.throwIfAborted();
  return connect(base.replace(/^http/, "ws") + path + "?" + new URLSearchParams({ ...query, wsTicket: ticket }), signal, opening);
}

export async function deviceScreenshot(host, input, signal) {
  const { hub, query } = device(input ?? {});
  const { call } = access(host);
  const response = await call(`/api/device-hub/vendor/${hub}/api/screenshot`, query,
    { signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(openTimeout)]) });
  if (!response.ok) refused(response, "The screenshot is unavailable.");
  const parts = [];
  let size = 0;
  for await (const part of response.body ?? []) {
    if ((size += part.length) > maxScreenshot) fail(413, "The screenshot is too large.");
    parts.push(part);
  }
  return Buffer.concat(parts, size);
}

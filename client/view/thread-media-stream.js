// SPDX-License-Identifier: MPL-2.0
import { call } from "./bridge.js";
import { request, t } from "./ui.js";

const disconnected = t("Connection lost.", "Utracono połączenie.");
const denied = t("You don’t have access to this view.", "Nie masz dostępu do tego widoku.");

// One mounted, visible surface owns one session. Even an open that resolves
// after navigation has to yield its ID for cleanup, so use the bridge directly.
export function stream(threadId, tab, canvas, handlers) {
  let id, pipelined, stopped = false, writing = false, parts = [], painted = false;
  let origin, interactive = false;
  const { stage } = handlers;
  const size = () => {
    const scale = Math.min(window.devicePixelRatio, 2);
    return { maxWidth: Math.round(stage.clientWidth * scale), maxHeight: Math.round(stage.clientHeight * scale) };
  };
  let stopWatchingSize;
  const queue = [];
  const drop = () => call("threadMediaClose", { id }).catch(() => {});
  function close() {
    if (stopped) return;
    stopped = true;
    stopWatchingSize?.();
    replies.clear();
    queue.length = 0;
    parts = [];
    canvas.width = 0;
    if (id) void drop();
  }

  function fail(error) {
    if (stopped) return;
    close();
    handlers.error(error?.status === 403 ? denied : typeof error === "string" ? error : disconnected);
  }

  // The web bridge uses independent requests. Keep key and pointer edges in
  // order, coalescing only motion that has no intervening click or keystroke.
  async function write() {
    writing = true;
    try {
      while (!stopped && queue.length) {
        // Flush the events accumulated during one round trip in a single request.
        const data = pipelined && queue.length > 1 ? queue.splice(0) : queue.shift();
        await request("threadMediaSend", { id, data });
      }
    } catch (error) { fail(error); }
    finally { writing = false; }
  }
  function send(data) {
    if (!id || stopped) return;
    if (data.type === "takeControl" && tab.kind === "preview") {
      stopWatchingSize?.();
      data = { ...data, size: size() };
    }
    const tail = queue.at(-1);
    if (tail?.type === data.type && (data.type === "resize" ||
        (tail.action === "move" && data.action === "move" && tail.buttons === data.buttons))) {
      queue.pop();
    } else if (tail?.type === "wheel" && data.type === "wheel" && tail.modifiers === data.modifiers) {
      tail.deltaX += data.deltaX;
      tail.deltaY += data.deltaY;
      return;
    }
    if (queue.length >= 128) return fail(disconnected);
    queue.push(data);
    if (!writing) void write();
  }

  async function draw(message) {
    if (message.start) parts = [];
    parts.push(message.bytes ?? (Uint8Array.fromBase64 ? Uint8Array.fromBase64(message.base64) :
      Uint8Array.from(atob(message.base64), c => c.charCodeAt(0))));
    if (message.more) return;
    const type = tab.kind === "device" ? "image/png" : "image/jpeg";
    const blob = new Blob(parts, { type });
    parts = [];
    const frame = await createImageBitmap(blob);
    try {
      if (stopped) return;
      if (!painted || canvas.width !== frame.width || canvas.height !== frame.height) {
        canvas.width = frame.width;
        canvas.height = frame.height;
        canvas.parentElement.style.setProperty("--ratio", frame.width / frame.height);
      }
      canvas.getContext("2d", { alpha: false }).drawImage(frame, 0, 0);
      if (origin !== message.origin) {
        origin = message.origin;
        handlers.origin(origin);
      }
      if (!painted) {
        painted = true;
        handlers.ready(true);
      }
    } finally { frame.close(); }
  }

  async function open() {
    const initial = tab.kind === "preview" ? size() : undefined;
    ({ id, pipelined } = await call("threadMediaOpen", { threadId, tab, size: initial }));
    if (stopped) return drop();
    // Capture limits are fixed at socket open. Reopen a watch after a substantial
    // resize, but never interrupt control (especially private sign-in) to do so.
    if (initial) {
      let resizeTimer;
      function resized() {
        clearTimeout(resizeTimer);
        const { maxWidth, maxHeight } = size();
        if (maxWidth && maxHeight && (Math.abs(maxWidth - initial.maxWidth) > initial.maxWidth * 0.15 ||
            Math.abs(maxHeight - initial.maxHeight) > initial.maxHeight * 0.15)) {
          resizeTimer = setTimeout(handlers.retry, 300);
        }
      }
      const observer = new ResizeObserver(resized);
      observer.observe(stage);
      window.addEventListener("resize", resized);
      stopWatchingSize = () => {
        observer.disconnect();
        window.removeEventListener("resize", resized);
        clearTimeout(resizeTimer);
      };
    }
    poll();
    if (pipelined) poll();
  }

  // Two outstanding reads overlap the round trip and image decode. Independent
  // web requests can finish out of order, including across a control change.
  const replies = new Map();
  let next = 0, draining = false;
  function poll() {
    void request("threadMediaRead", { id, pipelined }).then(receive).catch(fail);
  }
  async function receive(reply) {
    if (stopped) return;
    if (pipelined) replies.set(reply.sequence, reply.message);
    else replies.set(next, reply);
    if (draining) return;
    draining = true;
    while (!stopped && replies.has(next)) {
      const message = replies.get(next);
      replies.delete(next++);
      if (message?.type !== "closed") poll();
      if (!message) {
        if (!painted) handlers.waiting();
        continue;
      }
      switch (message.type) {
        case "closed":
          if (message.code === 1012) {
            close();
            return handlers.retry();
          }
          return fail(message.code === 4404 ? t("This tab was closed.", "Karta została zamknięta.") :
            message.code === 4503 ? t("The host browser needs setup.", "Przeglądarka na hoście wymaga konfiguracji.") :
              disconnected);
        case "frame": await draw(message); break;
        case "control":
          if (!interactive && message.interactive) {
            // The new interaction socket may have attached to a different
            // document. Wait for its own pixels before accepting input.
            interactive = true;
            painted = false;
            parts = [];
            origin = undefined;
            canvas.width = 0;
            handlers.viewport.current = null;
            handlers.ready(false);
            handlers.origin(undefined);
          }
          if (message.controller !== "you" || !message.canOperate) queue.length = 0;
          handlers.control(message);
          break;
        case "viewport": handlers.viewport.current = message; break;
        case "element": case "clipboard": handlers.reply(message); break;
        case "selectMenu": handlers.menu(message); break;
        case "selectMenuClosed": handlers.menu(null); break;
        case "pointer": handlers.pointer(message); break;
      }
    }
    draining = false;
  }
  void open().catch(fail);
  return { send, close, get id() { return id; } };
}

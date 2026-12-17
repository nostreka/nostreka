// SPDX-License-Identifier: MPL-2.0
import { call } from "./bridge.js";
import { request, t } from "./ui.js";

const disconnected = t("Connection lost.", "Utracono połączenie.");
const denied = t("You don’t have access to this view.", "Nie masz dostępu do tego widoku.");

// One mounted, visible surface owns one session. Even an open that resolves
// after navigation has to yield its ID for cleanup, so use the bridge directly.
export function stream(threadId, tab, canvas, handlers) {
  let id, stopped = false, writing = false, parts = "", painted = false;
  let origin, interactive = false;
  const queue = [];
  const drop = () => call("threadMediaClose", { id }).catch(() => {});
  function close() {
    if (stopped) return;
    stopped = true;
    queue.length = 0;
    parts = "";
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
      while (!stopped && queue.length) await request("threadMediaSend", { id, data: queue.shift() });
    } catch (error) { fail(error); }
    finally { writing = false; }
  }
  function send(data) {
    if (!id || stopped) return;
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
    parts = (message.start ? "" : parts) + message.base64;
    if (message.more) return;
    const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(parts) : Uint8Array.from(atob(parts), c => c.charCodeAt(0));
    parts = "";
    const type = tab.kind === "device" ? "image/png" : "image/jpeg";
    const frame = await createImageBitmap(new Blob([bytes], { type }));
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

  async function read() {
    ({ id } = await call("threadMediaOpen", { threadId, tab }));
    if (stopped) return drop();
    while (!stopped) {
      const message = await request("threadMediaRead", { id });
      if (stopped) return;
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
            parts = "";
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
  }
  void read().catch(fail);
  return { send, close, get id() { return id; } };
}
